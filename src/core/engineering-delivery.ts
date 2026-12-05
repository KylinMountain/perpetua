import { execFile } from 'node:child_process';
import { continuationWindowMs, engineeringCheckPath } from './engineering-limits.js';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, relative as relativePath, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { id } from './domain.js';
import { departmentCall, isDepartmentUnavailable, type CheckQuota, type RecordUsage } from './resource-budget.js';
import type { Governance } from './governance.js';
import { agentKinds, type Agent, type AgentKind } from './agents.js';
import { worktreeBase, prepareWorktree, engineeringArtifact, uncommittedFiles, defaultBranch, currentBranch, linkedCheckout } from './engineering-worktree.js';
import { EmployeeTeam, type EmployeeSnapshot } from './employee-team.js';
import { runAgentSession, nativeSessionCapabilities, processExited, type AgentSessionTurn, type NativeSessionReceipt } from './agent-session-runner.js';
import type { WorkspaceRegistry, SessionRecord, SessionInput } from './workspace-registry.js';
import { continuation, type Continuation, type DiscoveredWorkspace } from './project-discovery.js';
import { engineeringContext, engineeringArtifactDigest, engineeringArtifactDigestSync, type EngineeringContext, type PreviousEngineeringAttempt } from './engineering-context.js';

// 研发部 hands an approved goal to the Owner's chosen agent, which works in the project itself and manages its own
// branches and commits. A test check is optional: without one the agent's own account of what it did is the report,
// and the Owner decides what comes next. A separately approved finite continuation may repair failed checks.

const exec = promisify(execFile);
const relative = engineeringCheckPath;
const editorialInput = z.strictObject({ projectId:id, employeeId:id.optional(), teamId:id.optional(), reviewerEmployeeId:id.optional() });
const continuationInput = z.strictObject({ maxAttempts: z.number().int().min(2).max(10), expiresAt: z.number().int().positive() });
export const engineeringScope = z.strictObject({ projectId: id, goal: z.string().trim().min(1).max(4000), check: relative.optional(), employeeId: id.optional(), teamId:id.optional(), qaEmployeeId:id.optional(), requireOwnerReview:z.boolean().optional(), correlationId:id.optional(), parentRequestId:id.optional(), parentExplorationId:id.optional(), baseCommit: z.string().regex(/^[a-f0-9]{40,64}$/).optional(),
  branch: z.string().regex(/^perpetua\/[a-z0-9-]{1,80}$/).optional(),
  checkout: z.string().startsWith('/').max(4096).optional(),
  editorial: editorialInput.optional(),
  continuation: continuationInput.optional(),
}).refine(s => s.goal.length + (s.check?.length ?? 0) <= 860, '授权范围太长，无法在确认卡上完整显示')
  .refine(s => !s.continuation || !!s.check, '持续推进必须配置独立验收测试');
type Scope = z.infer<typeof engineeringScope>;
type Job = { owner_id: string; project_id: string; report_id: string; project_version: number; goal: string; state: string;
  exit_confirmed: number; worktree: string | null; worker_pid: number | null; attempt: number; requested_runtime: AgentKind | null; employee_id: string | null; accepted_at: number | null; requested_session: string | null;
  employee_snapshot: string | null; editor_snapshot: string | null; check_digest: string | null; attempt_count: number; retry_at: number | null; wait_reason: string | null; evidence: string | null;
  team_id:string|null; qa_employee_id:string|null; qa_snapshot:string|null; artifact_digest:string|null; artifact_exclusions:string|null;
  cancel_requested_at:number|null; owner_review_required:number; correlation_id:string|null; parent_request_id:string|null; operation_id:string|null };
type TrackedEngineeringTurn = { session:SessionRecord; operationId:string; replayed?:string };
/** `cwd` is where a resumed session was started (the workspace or a directory inside it); tools look sessions up by it. */
const sessionRequest = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('resume'), tool: z.enum(agentKinds), sessionId: z.string().trim().min(1).max(200) }),
  z.strictObject({ mode: z.literal('new'), tool: z.enum(agentKinds).optional() }),
]);
export const dispatchInput = z.strictObject({ projectId: id, goal: z.string().trim().min(1).max(4000), session: sessionRequest,
  workspace: z.enum(['auto','main','worktree']).default('auto'), employeeId:id.optional(), teamId:id.optional(),
  qaEmployeeId:id.optional(), check:relative.optional(), editorial:editorialInput.optional(), continuation:continuationInput.optional(),
  requireOwnerReview:z.boolean().optional(), operationId:id.optional(), correlationId:id.optional(), parentRequestId:id.optional(), parentExplorationId:id.optional() })
  .refine(input => !input.continuation || !!input.check, '持续推进必须配置独立验收测试');
export type EngineeringDispatchInput = z.input<typeof dispatchInput>;
export const engineeringReviewInput = z.strictObject({ reportId:id,attempt:z.number().int().positive().default(1),accepted:z.boolean(),note:z.string().trim().max(4000),expectedArtifactDigest:z.string().regex(/^[a-f0-9]{64}$/).optional() });
export const qaRequestInput = z.strictObject({ reportId:id, attempt:z.number().int().positive(), employeeId:id.optional(),
  teamId:id.optional(), check:relative.optional(), expectedArtifactDigest:z.string().regex(/^[a-f0-9]{64}$/).optional(), operationId:id.optional() });
/** A session active this recently in the project directory may still be open in the Owner's own window. */
const busyWindowMs = 10 * 60_000;
const agentNames: Record<string, string> = { codex: 'Codex', claude: 'Claude Code', dsh: 'DSH' };
const slug = (text: string) => { const ascii = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return ascii ? '-' + ascii : ''; };

// The secretary names a session it saw in its context. If that session has since gone, a new one starts with the
// project context instead of silently continuing somewhere else.
function requestedSelection(request: z.infer<typeof sessionRequest>, sessions: DiscoveredWorkspace['sessions']): Continuation {
  if (request.mode === 'new') return { mode: 'new', reason: 'secretary_new', lastActiveAt: null };
  const found = sessions.find(item => item.tool === request.tool && item.sessionId === request.sessionId);
  return found ? { mode: 'resume', tool: found.tool, sessionId: found.sessionId, lastActiveAt: found.lastActiveAt, reason: 'secretary' }
    : { mode: 'new', reason: 'secretary_session_missing', lastActiveAt: null };
}

export type EngineeringTurn = AgentSessionTurn & { sessionId: string | null; cwd?: string; context: EngineeringContext;
  started?(pid?: number): void; recordSession?(sessionId: string): void };
export type EngineeringReply = string | { text: string; sessionId: string | null };
export type AgentRun = (agent: Agent, workspace: string, prompt: string, signal: AbortSignal | undefined, record: RecordUsage,
  turn?: EngineeringTurn) => Promise<EngineeringReply | undefined>;
export type EngineeringQAContext = { employeeId:string; authorEmployeeId:string; snapshot:EmployeeSnapshot;
  requestId:string; reportId:string; attempt:number; artifactDigest:string; sessionId:null; permissions:'verify_only' };
export type CheckRun = (workspace: string, check: string, signal?: AbortSignal, context?:EngineeringQAContext) => Promise<{ passed: boolean; output: string }>;
export type EngineeringConfig = {
  workspaces?: WorkspaceRegistry;
  discover?: () => Promise<DiscoveredWorkspace[]>;
  defaultRuntime?: () => AgentKind;
  defaultWriterRuntime?: () => AgentKind;
  /** Resolve a discovered session's own tool; never silently resume it with a different agent. */
  agentFor?: (kind: AgentKind) => Agent | undefined;
};

const agentTimeoutMs = 60 * 60_000;
const checkTimeoutMs = 10 * 60_000;
const digest = async (path: string) => createHash('sha256').update(await readFile(path)).digest('hex');
const maxAttempts = (scope: Scope) => scope.continuation?.maxAttempts ?? 1;
const validSessionId = (value: unknown): value is string => typeof value === 'string' && /^[\w][\w.:-]{0,255}$/.test(value);

// Keep the delivery location even for projects outside Git. Porcelain v2 also identifies an unborn branch.
async function checkoutReference(workspace: string) {
  const { stdout } = await exec('git', ['--no-optional-locks', '-C', workspace, 'status', '--porcelain=v2', '--branch',
    '--untracked-files=no', '--ignore-submodules=all', '--', ':(exclude)**'],
    { timeout: 5000, env: { ...process.env, LC_ALL: 'C' } }).catch((error: Error & { stderr?: string }) => {
    if (error.stderr?.includes('not a git repository')) return { stdout: '' };
    throw new Error('无法核对项目的 Git 工作区：' + error.message);
  });
  const branch = stdout.split('\n').filter(line => line.startsWith('# branch.head ') || line.startsWith('# branch.oid '));
  return JSON.stringify({ workspace, branch });
}

/** The department-report card holds a short line; the full report stays in the delivery's detail for the secretary. */
function headline(text: string) {
  return text.length <= 1000 ? text : text.slice(0, 999) + '…';
}

function receiptId(kind: string, job: Job) {
  return kind + '-' + job.report_id + (job.attempt === 1 ? '' : '-' + job.attempt);
}

export function deliveryPrompt(scope: Scope, context?: EngineeringContext, attempt = 1) {
  return `你是研发部，老板已批准下面这个目标，请在当前项目里完成它。

目标：${scope.goal}

${scope.continuation ? `本次有限授权：最多 ${scope.continuation.maxAttempts} 次 Agent 调用（含首轮），到期时间 ${new Date(scope.continuation.expiresAt).toISOString()}。这是第 ${attempt} 次。只能围绕上面的目标修复验收失败；通过后立即停止。\n` : '本次授权只执行一次。\n'}

- 怎么改、要不要开分支、何时提交，按这个项目平时的做法自己决定。
${scope.check ? `- 完成后运行 \`node --test ${scope.check}\` 确认通过。不要修改 ${scope.check}，Perpetua 会用它独立验收。\n` : ''}- 不要推送，不要发布，不要开 PR。
- 最后说清楚：做了什么、改了哪些地方、改动在哪个分支或提交上、怎么跑起来看效果，以及没做完或拿不准的地方。
${context ? '\n' + contextNotes(scope, context) : ''}`;
}

/** The project facts an agent reads before working, as short labelled lines. The structured snapshot itself is
 * stored with the attempt for audit; the agent only needs what helps it pick the work back up. */
function contextNotes(scope: Scope, context: EngineeringContext) {
  const line = (label: string, value: string | null | undefined) => value ? `- ${label}：${value}` : '';
  const short = (value: string, size = 160) => value.replace(/\s+/g, ' ').trim().slice(0, size);
  const previous = context.previousAttempt;
  const previousEvidence = previous?.evidence as { passed?: boolean; output?: string } | null | undefined;
  const ownGoal = short(scope.goal, 30);
  const reports = context.reports.filter(report => !report.summary.includes(ownGoal)).slice(0, 4);
  const resumed = context.session.mode === 'resume';
  const sections = [
    '## 项目现状（供参考，不是新的授权）',
    resumed ? '你在原来的会话里接着做，之前的上下文仍然有效；下面只是最新情况。'
      : '先读项目自己的 AGENTS.md 和约定。这是新会话，下面是恢复上下文用的事实。',
    line('项目', context.project.title + (context.project.purpose ? `（${short(context.project.purpose, 80)}）` : '')),
    line('Git', [context.git.branch && `分支 ${context.git.branch}`, context.git.head && `HEAD ${context.git.head.slice(0, 7)}`,
      context.git.status ? `未提交改动 ${context.git.status.split('\n').filter(Boolean).length} 处` : '工作区干净'].filter(Boolean).join('，')),
    context.git.recent ? '- 最近提交：' + context.git.recent.split('\n').filter(Boolean).join('；') : '',
    previous ? line('上一轮', `第 ${previous.attempt} 次（${previous.agent}）${previousEvidence?.passed === false ? '验收没通过，只在原目标内修正，不改验收入口' : previous.state}`
      + (previousEvidence?.output ? `。验收输出末尾：${short(previousEvidence.output.slice(-400), 400)}` : '')) : '',
    ...context.goals.map(goal => line('目标', short(String(goal.title), 120))),
    ...context.commitments.map(item => line('承诺', short(String(item.deliverable), 120))),
    ...reports.map(report => line('最近汇报', short(report.summary))),
    ...context.memories.map(memory => line('项目记忆', short(String(memory.text)))),
    context.employee ? line('你的岗位', context.employee.name + (context.employee.instructions ? `：${short(context.employee.instructions, 200)}` : '')) : '',
    ...(context.employee?.memories ?? []).slice(0, 6).map(memory => line('个人经验', short(String((memory as { text?: unknown }).text ?? ''), 160))),
  ];
  return sections.filter(Boolean).join('\n');
}

export const runDeliveryAgent: AgentRun = async (agent, workspace, prompt, signal, record, turn) => {
  return runAgentSession({agent,mode:'engineering',cwd:workspace,prompt,signal,record,timeoutMs:agentTimeoutMs,
    turn:{...turn,onStarted:pid=>{turn?.started?.(pid);turn?.onStarted?.(pid);},onNative:receipt=>{
      if (receipt.nativeSessionId) turn?.recordSession?.(receipt.nativeSessionId);
      turn?.onNative?.(receipt);
    }}});
};

export const runCheck: CheckRun = async (workspace, check, signal) => {
  // A parent test runner's context would switch the child to its internal reporter protocol.
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  try {
    const { stdout } = await exec(process.execPath, ['--test', '--test-reporter=tap', check],
      { cwd: workspace, env, signal, timeout: checkTimeoutMs, maxBuffer: 4_000_000 });
    return { passed: /^# pass [1-9]\d*$/m.test(stdout) && /^# fail 0$/m.test(stdout), output: stdout.slice(-2500) };
  } catch (e) {
    const error = e as Error & { stdout?: string; stderr?: string };
    if (signal?.aborted) throw e;
    return { passed: false, output: ((error.stdout ?? '') + (error.stderr ?? '') || error.message).slice(-2500) };
  }
};

export class EngineeringDelivery {
  readonly team: EmployeeTeam;
  private active = new Map<string, Job>();
  private controllers = new Map<string, AbortController>();

  constructor(private db: DatabaseSync, private governance: Governance, private owner: string,
    private agent: (kind?: AgentKind) => Agent | undefined, private checkQuota?: CheckQuota,
    private run: AgentRun = runDeliveryAgent, private check: CheckRun = runCheck, private now: () => number = Date.now,
    private config: EngineeringConfig = {}) {
    this.team = new EmployeeTeam(db, owner, this.now);
    this.team.initializeDefaults();
    db.prepare("UPDATE engineering_delivery SET state='interrupted' WHERE owner_id=? AND state='running'").run(owner);
    db.prepare("UPDATE engineering_delivery_attempts SET state='interrupted' WHERE owner_id=? AND state='running'").run(owner);
    db.prepare("UPDATE engineering_qa_requests SET state='unknown',finished_at=? WHERE owner_id=? AND state IN ('running','draining')").run(this.now(),owner);
  }

  // The secretary hands over work it understood from the Owner's words. It starts at once, in the session the secretary
  // picked or a new one; nothing waits for a confirmation card. Like Orca or Multica, the work shares the project
  // directory only while nobody else is in it: uncommitted changes, a session that was active minutes ago or other work
  // still running there send it to its own Git worktree and branch instead. The result comes back as a department
  // report that the secretary relays in conversation.
  async dispatch(raw: unknown) {
    const input = dispatchInput.parse(raw);
    const requestDigest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const duplicate = () => {
      if (!input.operationId) return;
      const row = this.db.prepare('SELECT report_id,state,employee_id,qa_employee_id,team_id,request_digest FROM engineering_delivery WHERE owner_id=? AND operation_id=?')
        .get(this.owner,input.operationId);
      if (!row) return;
      return row.request_digest === requestDigest
        ? { status:'duplicate' as const, reportId:String(row.report_id), state:String(row.state), duplicate:true,
          leadEmployeeId:String(row.employee_id), qaEmployeeId:row.qa_employee_id as string|null, teamId:row.team_id as string|null }
        : { status:'denied' as const, reason:'operation_payload_conflict' };
    };
    const replay = duplicate();
    if (replay) return replay;
    if (!this.prototypeParent(input,input.operationId)) return {status:'denied' as const,reason:'parent_exploration_not_current'};
    const project = this.db.prepare("SELECT workspace FROM projects WHERE owner_id=? AND id=? AND state='active'").get(this.owner,input.projectId);
    if (!project) return { status:'denied' as const, reason:'project_not_active' };
    if (input.continuation && (input.continuation.expiresAt <= this.now() || input.continuation.expiresAt > this.now()+continuationWindowMs))
      return { status:'denied' as const, reason:'continuation_expired_or_too_long' };
    const assignee = this.team.resolveRecipient({ employeeId:input.employeeId, teamId:input.teamId, role:'engineer' });
    if (assignee.status !== 'resolved') return assignee;
    const qa = this.team.resolveRecipient({ employeeId:input.qaEmployeeId, role:'qa', excludeEmployeeIds:[assignee.employeeId] });
    if (qa.status !== 'resolved') return qa;
    let editorial = input.editorial;
    if (editorial) {
      if (!this.editorialProject(editorial.projectId)) return { status:'denied' as const, reason:'editorial_project_not_active' };
      const editor = this.team.resolveRecipient({ employeeId:editorial.employeeId,teamId:editorial.teamId,role:'editor' });
      if (editor.status !== 'resolved') return editor;
      const reviewer = this.team.resolveRecipient({ employeeId:editorial.reviewerEmployeeId,role:'reviewer',excludeEmployeeIds:[editor.employeeId] });
      if (reviewer.status !== 'resolved') return reviewer;
      editorial = { ...editorial,employeeId:editor.employeeId,teamId:editor.teamId,reviewerEmployeeId:reviewer.employeeId };
    }
    const place = await this.placement(input,String(project.workspace));
    return this.governance.departmentTransaction(() => {
      const repeated = duplicate();
      if (repeated) return repeated;
      if (!this.prototypeParent(input,input.operationId)) return {status:'denied' as const,reason:'parent_exploration_not_current'};
      const current = this.db.prepare(`SELECT p.version FROM projects p LEFT JOIN project_department d
        ON d.owner_id=p.owner_id AND d.project_id=p.id WHERE p.owner_id=? AND p.id=? AND p.state='active'
        AND d.stopped_at IS NULL AND coalesce(d.department,'engineering')='engineering'`).get(this.owner,input.projectId);
      if (!current) return { status:'denied' as const, reason:'project_not_active' };
      const currentEngineer = this.team.resolveRecipient({employeeId:assignee.employeeId,teamId:assignee.teamId,role:'engineer'});
      if (currentEngineer.status !== 'resolved') return currentEngineer;
      const currentQA = this.team.resolveRecipient({employeeId:qa.employeeId,role:'qa',excludeEmployeeIds:[assignee.employeeId]});
      if (currentQA.status !== 'resolved') return currentQA;
      if (editorial && !this.editorialProject(editorial.projectId)) return {status:'denied' as const,reason:'editorial_project_not_active'};
      if (!input.operationId) {
        const existing = this.db.prepare(`SELECT report_id,employee_id,qa_employee_id,team_id FROM engineering_delivery WHERE owner_id=? AND project_id=?
          AND json_extract(goal,'$.goal')=? AND employee_id=? AND requested_session IS NOT NULL
          AND state IN ('queued','running','interrupted','awaiting_worker','awaiting_resource') ORDER BY rowid DESC LIMIT 1`)
          .get(this.owner,input.projectId,input.goal,assignee.employeeId);
        if (existing) return { status:'duplicate' as const,reportId:String(existing.report_id),duplicate:true,
          leadEmployeeId:String(existing.employee_id),qaEmployeeId:existing.qa_employee_id as string|null,teamId:existing.team_id as string|null };
      }
      const reportId = 'work-' + randomUUID();
      const branch = place.base ? 'perpetua/' + reportId.slice(5,13) + slug(input.goal) : undefined;
      const scope:Scope = { projectId:input.projectId,goal:input.goal,employeeId:assignee.employeeId,teamId:assignee.teamId,
        qaEmployeeId:qa.employeeId,check:input.check,continuation:input.continuation,editorial,
        requireOwnerReview:input.requireOwnerReview ?? !input.check,correlationId:input.correlationId,parentRequestId:input.parentRequestId,
        parentExplorationId:input.parentExplorationId,
        ...(place.base ? { baseCommit:place.base,branch } : {}),...(place.checkout ? { checkout:place.checkout } : {}) };
      const requested = place.base && input.session.mode === 'resume' ? { mode:'new' as const,tool:input.session.tool } : input.session;
      const tool = (kind?:string) => kind ? agentNames[kind] ?? kind : '默认 Agent';
      const where = place.checkout
        ? place.why + '，续接 ' + tool(requested.tool) + ' 会话 ' + (requested.mode === 'resume' ? requested.sessionId : '')
        : place.base
        ? place.why + '，从 ' + place.from + ' 开独立工作区，分支 ' + branch + '，' + (input.session.mode === 'resume'
          ? '新开 ' + tool(input.session.tool) + ' 会话接着会话 ' + input.session.sessionId + ' 的背景做'
          : '新开 ' + tool(requested.tool) + ' 会话')
        : place.why + '，在项目目录里' + (requested.mode === 'resume'
          ? '续接 ' + tool(requested.tool) + ' 会话 ' + requested.sessionId : '新开 ' + tool(requested.tool) + ' 会话');
      const recorded = this.governance.reportFromDepartment(this.owner,{ reportId,projectId:input.projectId,department:'engineering',kind:'accepted',
        factKey:reportId,causationId:input.correlationId ?? reportId,evidenceRefs:[reportId],createdAt:this.now(),urgency:'digest',
        summary:(assignee.employee.name + '接单「' + input.goal + '」。' + where + '。').slice(0,1000) });
      if (recorded.status === 'denied') return recorded;
      this.db.prepare(`INSERT INTO engineering_delivery
        (owner_id,report_id,project_id,project_version,goal,state,requested_session,requested_runtime,employee_id,employee_snapshot,
        editor_snapshot,qa_employee_id,qa_snapshot,team_id,operation_id,request_digest,owner_review_required,correlation_id,parent_request_id)
        VALUES (?,?,?,?,?,'queued',?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(this.owner,reportId,input.projectId,current.version,JSON.stringify(scope),
          JSON.stringify(requested),requested.tool ?? null,assignee.employeeId,JSON.stringify(this.employeeSnapshot(assignee.employeeId,input.projectId)),
          JSON.stringify(this.editorSnapshot(scope)),qa.employeeId,JSON.stringify(this.team.snapshot(qa.employeeId,undefined,input.projectId)),
          assignee.teamId ?? null,input.operationId ?? null,requestDigest,scope.requireOwnerReview ? 1 : 0,input.correlationId ?? reportId,input.parentRequestId ?? null);
      return { status:'queued' as const,reportId,where,branch:branch ?? null,leadEmployeeId:assignee.employeeId,
        qaEmployeeId:qa.employeeId,teamId:assignee.teamId ?? null };
    });
  }

  private editorialProject(projectId:string) {
    return Boolean(this.db.prepare(`SELECT 1 FROM projects p JOIN project_department d ON d.owner_id=p.owner_id AND d.project_id=p.id
      WHERE p.owner_id=? AND p.id=? AND p.state='active' AND d.department='operations' AND d.stopped_at IS NULL`).get(this.owner,projectId));
  }

  /** A prototype is a child of one reserved exploration attempt, even while its receipt is being recovered. */
  private prototypeParent(scope:Pick<Scope,'parentExplorationId'|'projectId'|'goal'|'check'|'employeeId'|'editorial'|'continuation'>,operationId?:string|null) {
    if (!scope.parentExplorationId) return true;
    if (!operationId) return false;
    const run=this.db.prepare(`SELECT x.spec,x.deadline,r.amount FROM idea_explorations x
      JOIN ideas i ON i.owner_id=x.owner_id AND i.id=x.idea_id
      JOIN projects p ON p.owner_id=x.owner_id AND p.id=x.project_id
      JOIN project_department pd ON pd.owner_id=p.owner_id AND pd.project_id=p.id
      JOIN responsibilities auth ON auth.owner_id=p.owner_id AND auth.project_id=p.id
      JOIN idea_exploration_attempts a ON a.exploration_id=x.id AND a.owner_id=x.owner_id
      JOIN dispatches d ON d.id=a.dispatch_id
      JOIN reservations r ON r.dispatch_id=d.id
      WHERE x.owner_id=? AND x.id=? AND x.stopped_at IS NULL AND x.finished_at IS NULL AND x.deadline>?
        AND i.version=x.idea_version AND i.state IN ('triaged','proposed')
        AND p.state='active' AND pd.department='lab' AND pd.stopped_at IS NULL
        AND auth.charter_revision=x.charter_revision AND auth.generation=x.responsibility_generation
        AND NOT EXISTS(SELECT 1 FROM responsibility_transfers t WHERE t.owner_id=p.owner_id AND t.project_id=p.id AND t.state='pending')
        AND a.stage='prototype' AND a.generation=x.version AND d.operation_id=?
        AND d.state IN ('running','unknown') AND d.stop_requested_at IS NULL AND r.state IN ('held','pending_reconciliation')
        AND EXISTS(SELECT 1 FROM goals g WHERE g.owner_id=x.owner_id AND g.project_id=x.project_id AND g.id=x.goal_id
          AND g.version=1 AND g.state='active' AND json_extract(g.criteria,'$.explorationId')=x.id)
        AND EXISTS(SELECT 1 FROM open_commitments c WHERE c.owner_id=x.owner_id AND c.project_id=x.project_id AND c.id=x.commitment_id)
        AND EXISTS(SELECT 1 FROM work_requests w WHERE w.owner_id=x.owner_id AND w.project_id=x.project_id AND w.id=x.work_request_id
          AND w.response='accepted' AND w.cancelled_at IS NULL AND w.expired_at IS NULL)`)
      .get(this.owner,scope.parentExplorationId,this.now(),operationId);
    if (!run) return false;
    const prototype=(JSON.parse(String(run.spec)) as {prototype?:{projectId:string;goal:string;check:string;employeeId?:string;maxUnits:number}}).prototype;
    return Boolean(prototype && scope.projectId === prototype.projectId && scope.goal === prototype.goal && scope.check === prototype.check
      && (!prototype.employeeId || scope.employeeId === prototype.employeeId) && !scope.editorial
      && (scope.continuation?.maxAttempts ?? 1)<=prototype.maxUnits && Number(run.amount)>=prototype.maxUnits
      && (!scope.continuation || scope.continuation.expiresAt<=Number(run.deadline)));
  }

  private async placement(input: z.infer<typeof dispatchInput>, root: string):
    Promise<{ base?: string; from?: string; checkout?: string; why: string }> {
    const top = await worktreeBase(root);
    const start = top ? await defaultBranch(root) : undefined;
    const fresh = (why: string) => top ? { base: start?.commit ?? top, from: start?.name ?? '当前提交', why } : { why: why + '，但项目目录不是 Git 仓库根目录，只能在主目录做' };
    if (input.workspace === 'main') return { why: '按要求用主目录' };
    if (input.workspace === 'worktree') return fresh('按要求');
    const sessions = (await this.config.discover?.() ?? []).find(item => resolve(item.workspace) === resolve(root))?.sessions ?? [];
    if (input.session.mode === 'resume') {
      const { tool, sessionId } = input.session;
      const picked = sessions.find(item => item.tool === tool && item.sessionId === sessionId);
      if (picked) {
        const checkout = top ? await linkedCheckout(root, picked.path) : undefined;
        if (checkout) return { checkout, why: '这件事接着会话 ' + sessionId + ' 做，它在独立工作区 ' + checkout + ' 里，就在那里接着做' };
        if (sessionDirectory(picked.path, root)) return { why: '这件事接着会话 ' + sessionId + ' 做，它就在主目录里' };
      }
    }
    if (!top) return { why: '项目目录不是 Git 仓库根目录，在主目录做' };
    const dirty = await uncommittedFiles(root);
    if (dirty) return fresh(`主目录有 ${dirty} 个文件没提交，是别的事`);
    const branch = await currentBranch(root);
    if (start && branch !== start.name) return fresh(`主目录在${branch ? '分支 ' + branch + ' ' : '游离的提交'}上做别的事`);
    const running = this.db.prepare(`SELECT 1 FROM engineering_delivery WHERE owner_id=? AND project_id=? AND worktree IS NULL
      AND json_extract(goal,'$.checkout') IS NULL AND state IN ('queued','running','interrupted','awaiting_worker','awaiting_resource')`)
      .get(this.owner, input.projectId);
    if (running) return fresh('主目录里还有别的活在做');
    const busy = sessions.filter(item => item.lastActiveAt !== null && this.now() - item.lastActiveAt < busyWindowMs && sessionDirectory(item.path, root))
      .sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0))[0];
    if (busy) return fresh(`${Math.max(1, Math.round((this.now() - busy.lastActiveAt!) / 60_000))} 分钟前主目录还有 ${agentNames[busy.tool] ?? busy.tool} 会话在动`);
    return { why: '主目录干净，在' + (branch ? ' ' + branch : '') + ' 上，没人在用' };
  }

  async setup(raw: unknown) {
    const scope = engineeringScope.parse(raw);
    delete scope.baseCommit;
    if (scope.employeeId) {
      const project = this.db.prepare("SELECT workspace FROM projects WHERE owner_id=? AND id=? AND state='active'").get(this.owner,scope.projectId);
      if (!project) return false;
      scope.baseCommit = await worktreeBase(String(project.workspace));
    }
    if (scope.continuation && (scope.continuation.expiresAt <= this.now()
      || scope.continuation.expiresAt > this.now() + continuationWindowMs)) throw new Error('持续授权应在未来七天内到期');
    return this.governance.departmentTransaction(() => {
      if (!this.db.prepare("SELECT 1 FROM projects WHERE owner_id=? AND id=? AND state='active'").get(this.owner, scope.projectId)) return false;
      const engineer = this.team.resolveRecipient({ employeeId:scope.employeeId,teamId:scope.teamId,role:'engineer' });
      if (engineer.status !== 'resolved') return false;
      const qa = this.team.resolveRecipient({ employeeId:scope.qaEmployeeId,role:'qa',excludeEmployeeIds:[engineer.employeeId] });
      if (qa.status !== 'resolved') return false;
      if (scope.editorial) {
        if (!this.editorialProject(scope.editorial.projectId)) return false;
        const editor = this.team.resolveRecipient({ employeeId:scope.editorial.employeeId,teamId:scope.editorial.teamId,role:'editor' });
        if (editor.status !== 'resolved') return false;
        const reviewer = this.team.resolveRecipient({ employeeId:scope.editorial.reviewerEmployeeId,role:'reviewer',excludeEmployeeIds:[editor.employeeId] });
        if (reviewer.status !== 'resolved') return false;
        scope.editorial = { ...scope.editorial,employeeId:editor.employeeId,reviewerEmployeeId:reviewer.employeeId };
      }
      return this.configure(scope);
    });
  }

  private configure(scope: Scope) {
    const goal = JSON.stringify(scope);
    const active = this.db.prepare(`SELECT j.state FROM engineering_delivery j JOIN department_reports r
      ON r.owner_id=j.owner_id AND r.report_id=j.report_id WHERE j.owner_id=? AND j.project_id=? AND j.goal=?
      AND (j.state IN ('queued','running','interrupted','awaiting_resource','review') OR (j.state='offered' AND r.superseded_at IS NULL
      AND json_extract(r.body,'$.decision.expiresAt')>? AND NOT EXISTS (SELECT 1 FROM project_directives x
        WHERE x.owner_id=j.owner_id AND x.source_report_id=j.report_id AND json_extract(x.payload,'$.optionId')!='continue')))
      ORDER BY j.rowid DESC LIMIT 1`)
      .get(this.owner, scope.projectId, goal, this.now());
    if (active && (scope.baseCommit || active.state === 'offered' || JSON.stringify(this.spec(scope.projectId)) === goal)) return true;
    // Preparing a proposal does not replace the approved scope. Its immutable proposed scope lives in
    // engineering_delivery until the matching Owner choice is applied by authorize().
    const reportId = 'scope-' + randomUUID();
    const assignee = scope.employeeId && this.team.employee(scope.employeeId)?.name;
    const editorial = scope.editorial?.employeeId ? (scope.requireOwnerReview === false ? '独立QA验收后交给' : '人工验收后交给') + this.team.employee(scope.editorial.employeeId)?.name
      + '为运营项目 ' + scope.editorial.projectId + ' 写初稿并独立审稿。' : '';
    const recorded = this.governance.reportFromDepartment(this.owner, { reportId, projectId: scope.projectId, department: 'engineering',
      kind: 'decision', factKey: scope.baseCommit ? reportId : 'engineering-scope', causationId: reportId, evidenceRefs: [reportId], createdAt: this.now(), urgency: 'now',
      summary: (editorial + (assignee ? '交给' + assignee + '研发「' : '开始研发「') + scope.goal + '」？' + plan(scope)).slice(0, 1000),
      decision: { options: [{ id: 'continue', label: '继续推进', cost: cost(scope), consequence: (editorial + plan(scope)).slice(0, 1000) },
        { id: 'defer', label: '暂缓', cost: '无', consequence: '本次不执行。' }], recommendedOptionId: 'continue',
        expiresAt: Math.min(this.now() + 86_400_000, scope.continuation?.expiresAt ?? Number.MAX_SAFE_INTEGER), safeDefault: 'defer' } });
    if (recorded.status === 'denied') throw new Error(recorded.reason);
    if (recorded.status === 'recorded') {
      this.offer(scope.projectId, reportId, scope);
      this.db.prepare('INSERT INTO engineering_stalls VALUES (?,?,?,?,NULL,NULL)').run(this.owner, reportId, scope.projectId, this.now());
    }
    return true;
  }

  spec(project: string) {
    const row = this.db.prepare('SELECT spec FROM engineering_scopes WHERE owner_id=? AND project_id=?').get(this.owner, project);
    if (!row) return null;
    const parsed = engineeringScope.safeParse(JSON.parse(String(row.spec)));
    return parsed.success ? parsed.data : null;
  }

  private employeeSnapshot(employeeId: string | null, projectId?:string) {
    return employeeId ? this.team.snapshot(employeeId,this.config.defaultRuntime?.() ?? this.agent()?.kind,projectId) : null;
  }

  private editorSnapshot(scope: Scope) {
    return scope.editorial?.employeeId ? this.team.snapshot(scope.editorial.employeeId,this.config.defaultWriterRuntime?.(),scope.editorial.projectId) : null;
  }

  offer(project: string, report: string, spec: Scope) {
    const engineer = this.team.resolveRecipient({ employeeId:spec.employeeId,teamId:spec.teamId,role:'engineer' });
    if (engineer.status !== 'resolved') throw new Error('工程负责员工不可接单');
    const qa = this.team.resolveRecipient({ employeeId:spec.qaEmployeeId,role:'qa',excludeEmployeeIds:[engineer.employeeId] });
    if (qa.status !== 'resolved') throw new Error('找不到独立QA员工');
    this.db.prepare(`INSERT INTO engineering_delivery
      (owner_id,report_id,project_id,project_version,goal,state,employee_id,employee_snapshot,editor_snapshot,qa_employee_id,qa_snapshot,
      team_id,owner_review_required,correlation_id,parent_request_id)
      VALUES (?,?,?,0,?,'offered',?,?,?,?,?,?,?,?,?)`).run(this.owner,report,project,JSON.stringify(spec),engineer.employeeId,
        JSON.stringify(this.employeeSnapshot(engineer.employeeId,project)),JSON.stringify(this.editorSnapshot(spec)),qa.employeeId,
        JSON.stringify(this.team.snapshot(qa.employeeId,undefined,project)),engineer.teamId ?? null,
        (spec.requireOwnerReview ?? Boolean(spec.employeeId)) ? 1 : 0,spec.correlationId ?? report,spec.parentRequestId ?? null);
  }

  private compatibleVersion(job: Job, version: number, current: number) {
    if (version === current) return true;
    if (current < version) return false;
    const allowed=new Set(this.config.workspaces?.migrationVersions(job.project_id,version,current) ?? []);
    if (engineeringScope.parse(JSON.parse(job.goal)).baseCommit) {
      const rows = this.db.prepare(`SELECT DISTINCT d.entity_version AS version FROM decisions d JOIN project_directives x
      ON x.owner_id=d.actor_id AND x.directive_id=d.command_id JOIN engineering_delivery j
      ON j.owner_id=x.owner_id AND j.report_id=x.source_report_id AND j.project_id=d.project_id
      WHERE d.actor_id=? AND d.project_id=? AND d.verdict='allow' AND d.entity_version>? AND d.entity_version<=?
      AND x.kind='choose' AND json_extract(x.payload,'$.optionId')='continue' AND json_extract(j.goal,'$.baseCommit') IS NOT NULL`)
        .all(this.owner,job.project_id,version,current);
      for (const row of rows) allowed.add(Number(row.version));
    }
    // A verified directory-only move preserves the original scope and history. Any
    // uncovered project/authorization version still requires the usual new approval.
    return allowed.size===current-version;
  }

  private mappedCheckout(projectId:string,receipt:unknown) {
    if (!this.config.workspaces || typeof receipt!=='string') return receipt;
    try {
      const saved=JSON.parse(receipt) as {workspace?:unknown;branch?:unknown};
      if (typeof saved.workspace!=='string' || !Array.isArray(saved.branch)) return receipt;
      return JSON.stringify({workspace:this.config.workspaces.resolveProjectPath(projectId,saved.workspace),branch:saved.branch});
    } catch { return receipt; }
  }

  authorize(report: string, version: number) {
    return this.governance.departmentTransaction(() => {
      const job = this.db.prepare("SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=? AND state='offered'")
        .get(this.owner, report) as Job | undefined;
      if (!job) return false;
      const scope = engineeringScope.parse(JSON.parse(job.goal));
      const current = this.db.prepare(`SELECT p.version FROM projects p LEFT JOIN project_department d
        ON d.owner_id=p.owner_id AND d.project_id=p.id WHERE p.owner_id=? AND p.id=? AND p.state='active'
        AND d.stopped_at IS NULL AND coalesce(d.department,'engineering')='engineering'`).get(this.owner, job.project_id);
      if (!current || !this.compatibleVersion(job,version,Number(current.version)) || (scope.continuation && scope.continuation.expiresAt <= this.now())) {
        this.finish(job, 'blocked', '研发批准尚未开始执行，但项目版本、部门或授权有效期已变化；请重新确认。');
        return false;
      }
      if (!scope.baseCommit) this.db.prepare('INSERT INTO engineering_scopes VALUES (?,?,?) ON CONFLICT(owner_id,project_id) DO UPDATE SET spec=excluded.spec')
        .run(this.owner, job.project_id, job.goal);
      const employee = job.employee_snapshot ?? JSON.stringify(this.employeeSnapshot(job.employee_id,job.project_id));
      const editor = job.editor_snapshot ?? JSON.stringify(this.editorSnapshot(scope));
      this.db.prepare(`UPDATE engineering_delivery SET state='queued',project_version=?,employee_snapshot=?,editor_snapshot=?
        WHERE owner_id=? AND report_id=? AND state='offered'`).run(version,employee,editor,this.owner,report);
      return true;
    });
  }

  pending(project: string) {
    return !!this.db.prepare(`SELECT 1 FROM engineering_delivery WHERE owner_id=? AND project_id=?
      AND state IN ('queued','running','interrupted','awaiting_resource','awaiting_worker','unknown_start','review','returned')`).get(this.owner, project);
  }

  cost(project: string) { const scope = this.spec(project); return scope ? cost(scope) : '无'; }

  // Starting an agent call needs the project version and authorization window the Owner approved. Once a call has
  // started, and while checking what an interrupted call left, only pausing or stopping the project, moving it to
  // another department or replacing the goal ends the work: unrelated project edits and expiry do not discard it.
  private eligible(job: Job, phase: 'dispatch' | 'execution' = 'dispatch') {
    if (this.db.prepare('SELECT cancel_requested_at FROM engineering_delivery WHERE owner_id=? AND report_id=?').get(this.owner,job.report_id)?.cancel_requested_at != null) throw new Error('本委托已取消，停止后续执行');
    const project = this.db.prepare(`SELECT p.workspace,p.version FROM projects p LEFT JOIN project_department d
      ON d.owner_id=p.owner_id AND d.project_id=p.id WHERE p.owner_id=? AND p.id=? AND p.state='active'
      AND d.stopped_at IS NULL AND coalesce(d.department,'engineering')='engineering'`).get(this.owner, job.project_id);
    if (!project || (!JSON.parse(job.goal).baseCommit && !job.requested_session && JSON.stringify(this.spec(job.project_id)) !== job.goal)
      || (phase === 'dispatch' && !this.compatibleVersion(job,job.project_version,Number(project.version)))) throw new Error('项目版本、研发目标或部门已变化');
    const scope = engineeringScope.parse(JSON.parse(job.goal));
    if (!this.prototypeParent(scope,job.operation_id)) throw new Error('父探索已暂停、结束、版本变化或预算不再保留，停止原型执行');
    if (phase === 'dispatch' && scope.continuation && scope.continuation.expiresAt <= this.now())
      throw new Error('本次持续授权已到期，需要重新确认范围');
    return String(project.workspace);
  }

  private finish(job: Job, state: 'done' | 'blocked' | 'unverified' | 'unknown_start', detail: string) {
    const employee = job.employee_id && this.team.employee(job.employee_id);
    const waiting = employee && job.owner_review_required && (job.attempt_count > 0 || JSON.parse(job.goal).editorial) && (state === 'done' || state === 'unverified');
    const summary = employee ? employee.name + ' · ' + (waiting ? '提交老板评审。' : '') + detail : detail;
    this.governance.departmentTransaction(() => {
      if (!this.db.prepare(`SELECT 1 FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=?
        AND state IN ('offered','queued','running','interrupted','awaiting_worker','awaiting_resource')`).get(this.owner, job.report_id, job.attempt)) return;
      this.governance.reportFromDepartment(this.owner, { reportId: receiptId(state === 'unknown_start' ? 'unknown-start' : 'delivery', job), projectId: job.project_id,
        department: 'engineering', kind: waiting ? 'review' : state === 'done' || state === 'unverified' ? 'result' : 'blocked', factKey: 'delivery-' + job.report_id,
        causationId: job.report_id, urgency: 'digest', evidenceRefs: [job.report_id], summary: headline(summary), createdAt: this.now() });
      this.db.prepare('UPDATE engineering_delivery SET retry_at=NULL,wait_reason=NULL,state=?,finished_at=?,detail=? WHERE owner_id=? AND report_id=?')
        .run(waiting ? 'review' : state, this.now(), summary, this.owner, job.report_id);
      if (!job.attempt_count && state !== 'unknown_start') this.db.prepare('UPDATE engineering_delivery SET exit_confirmed=1 WHERE owner_id=? AND report_id=?').run(this.owner,job.report_id);
    });
  }

  private reviewTarget(input:z.infer<typeof engineeringReviewInput>) {
    const job = this.db.prepare("SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=? AND state='review' AND cancel_requested_at IS NULL")
      .get(this.owner,input.reportId,input.attempt) as Job|undefined;
    if (!job || !job.artifact_digest || (input.expectedArtifactDigest && job.artifact_digest !== input.expectedArtifactDigest)) return null;
    const project = this.db.prepare('SELECT workspace FROM projects WHERE owner_id=? AND id=?').get(this.owner,job.project_id);
    if (!project) return null;
    const scope = engineeringScope.parse(JSON.parse(job.goal));
    const path=job.worktree ?? scope.checkout ?? String(project.workspace);
    return { job,workspace:this.config.workspaces?.resolveProjectPath(job.project_id,path) ?? path };
  }

  private staleReview(job:Job) {
    this.governance.departmentTransaction(() => {
      const changed = this.db.prepare("UPDATE engineering_delivery SET state='returned',detail='受检工作树已变化，旧验收结论失效；由原作者核对后续办。' WHERE owner_id=? AND report_id=? AND attempt=? AND state='review'")
        .run(this.owner,job.report_id,job.attempt).changes;
      if (!changed) return;
      this.db.prepare("UPDATE engineering_editorial_handoffs SET material_state='stale' WHERE owner_id=? AND report_id=?").run(this.owner,job.report_id);
      this.governance.reportFromDepartment(this.owner,{reportId:receiptId('stale-review',job),projectId:job.project_id,department:'engineering',kind:'blocked',
        factKey:'delivery-'+job.report_id,causationId:job.report_id,evidenceRefs:[job.report_id],urgency:'now',createdAt:this.now(),
        summary:'工程受检工作树已变化，旧版本的验收操作未生效，原作者需核对后续办。'});
    });
    return false;
  }

  async reviewVerified(raw:unknown) {
    const input=engineeringReviewInput.parse(raw), target=this.reviewTarget(input);
    if (!target) return false;
    const actual=await engineeringArtifactDigest(target.workspace,undefined,JSON.parse(target.job.artifact_exclusions ?? '[]')).catch(()=>null);
    if (!actual || actual !== target.job.artifact_digest) return this.staleReview(target.job);
    return this.applyReview(input,actual);
  }

  // Retained for existing synchronous integrations; it has the same content-version gate.
  review(raw:unknown) {
    const input=engineeringReviewInput.parse(raw), target=this.reviewTarget(input);
    if (!target) return false;
    let actual:string|null;
    try { actual=engineeringArtifactDigestSync(target.workspace,JSON.parse(target.job.artifact_exclusions ?? '[]')); } catch { actual=null; }
    if (!actual || actual !== target.job.artifact_digest) return this.staleReview(target.job);
    return this.applyReview(input,actual);
  }

  private applyReview(input:z.infer<typeof engineeringReviewInput>,verifiedDigest:string) {
    const {reportId,attempt,accepted,note,expectedArtifactDigest}=input;
    if (!accepted && !note) return false;
    return this.governance.departmentTransaction(() => {
      const job = this.db.prepare("SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=? AND state='review' AND attempt=?")
        .get(this.owner,reportId,attempt) as Job | undefined;
      if (!job || job.artifact_digest !== verifiedDigest || (expectedArtifactDigest && job.artifact_digest !== expectedArtifactDigest)) return false;
      const scope = engineeringScope.parse(JSON.parse(job.goal));
      const name = this.team.employee(job.employee_id!)?.name;
      const summary = name + ' · 「' + scope.goal + '」' + (accepted ? '已由老板验收。' : '退回修改。') + note;
      const report = this.governance.reportFromDepartment(this.owner, { reportId: receiptId('review', job), projectId: job.project_id,
        department: 'engineering', kind: accepted ? 'result' : 'blocked', factKey: 'delivery-' + reportId, causationId: reportId,
        urgency: 'digest', evidenceRefs: [reportId], summary: headline(summary), createdAt: this.now() });
      if (report.status === 'denied') return false;
      this.db.prepare("UPDATE engineering_delivery SET state=?,detail=coalesce(detail || char(10),'') || ? WHERE owner_id=? AND report_id=?")
        .run(accepted ? 'done' : 'returned',summary,this.owner,reportId);
      return true;
    });
  }

  confirmStopped(raw: unknown) {
    const { reportId,attempt } = z.strictObject({ reportId:id,attempt:z.number().int().positive() }).parse(raw);
    if (this.controllers.has(reportId)) return false;
    const confirmed=this.governance.departmentTransaction(() => {
      const qa = this.db.prepare(`UPDATE engineering_qa_requests SET state='blocked',finished_at=?
        WHERE owner_id=? AND report_id=? AND attempt=? AND state IN ('unknown','draining')`).run(this.now(),this.owner,reportId,attempt).changes;
      const changed = this.db.prepare(`UPDATE engineering_delivery SET exit_confirmed=1,
        state=CASE WHEN cancel_requested_at IS NULL THEN 'interrupted' ELSE 'cancelled' END
        WHERE owner_id=? AND report_id=? AND attempt=? AND state IN ('unknown_start','draining')`).run(this.owner,reportId,attempt).changes;
      return Boolean(qa || changed);
    });
    if (confirmed) {
      const job=this.db.prepare('SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=?')
        .get(this.owner,reportId,attempt) as Job|undefined;
      if (job) this.reconcileStoppedSessions(job,true);
    }
    return confirmed;
  }

  resume(raw: unknown) {
    const { reportId, attempt, runtime } = z.strictObject({ reportId: id,
      attempt: z.number().int().positive(), runtime: z.enum(agentKinds) }).parse(raw);
    return this.governance.departmentTransaction(() => {
      const job = this.db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=?
        AND state='returned' AND exit_confirmed=1 AND employee_id IS NOT NULL`).get(this.owner, reportId, attempt) as Job | undefined;
      if (!job || this.db.prepare("SELECT 1 FROM engineering_qa_requests WHERE owner_id=? AND report_id=? AND state IN ('queued','running','draining','unknown')").get(this.owner,reportId)) return false;
      try { this.eligible(job); } catch { return false; }
      const scope=engineeringScope.parse(JSON.parse(job.goal));
      if (scope.parentExplorationId && job.attempt_count>=maxAttempts(scope)) return false;
      this.db.prepare(`INSERT INTO engineering_attempt_history
        SELECT owner_id,report_id,attempt,actual_runtime,detail,evidence,checkout,finished_at FROM engineering_delivery
        WHERE owner_id=? AND report_id=?`).run(this.owner, reportId);
      this.db.prepare("UPDATE engineering_editorial_handoffs SET material_state='stale' WHERE owner_id=? AND report_id=?").run(this.owner,reportId);
      this.db.prepare(`UPDATE engineering_delivery SET state='queued',attempt=attempt+1,requested_runtime=?,
        exit_confirmed=0,actual_runtime=NULL,checkout=NULL,evidence=NULL,finished_at=NULL
        WHERE owner_id=? AND report_id=?`).run(runtime, this.owner, reportId);
      const receipt = this.governance.reportFromDepartment(this.owner, { reportId: 'resume-' + reportId + '-' + (attempt + 1),
        projectId: job.project_id, department: 'engineering', kind: 'accepted', factKey: 'delivery-' + reportId,
        causationId: reportId, evidenceRefs: [reportId], createdAt: this.now(), urgency: 'digest',
        summary: this.team.employee(job.employee_id!)?.name + '将用 ' + runtime + ' 继续「' +
          engineeringScope.parse(JSON.parse(job.goal)).goal + '」，等待启动。' });
      if (receipt.status === 'denied') throw new Error(receipt.reason);
      return true;
    });
  }

  private previous(job: Job): PreviousEngineeringAttempt | null {
    const row = this.db.prepare(`SELECT attempt,agent,session_id,resulting_session_id,state,evidence FROM engineering_delivery_attempts
      WHERE owner_id=? AND report_id=? ORDER BY attempt DESC LIMIT 1`).get(this.owner, job.report_id);
    return row ? { sourceRef: `engineering-delivery:${job.report_id}:attempt:${row.attempt}`,
      attempt: Number(row.attempt), agent: String(row.agent), sessionId: row.session_id as string | null,
      resultingSessionId: row.resulting_session_id as string | null, state: String(row.state),
      evidence: row.evidence ? JSON.parse(String(row.evidence)) : null } : null;
  }

  private recordEvidence(job: Job, result: { passed: boolean; output: string }, phase: 'before_execution' | 'after_execution' | 'recovery') {
    // QA context carries the reviewer's private profile and memories. It stays in the QA request record only:
    // delivery evidence feeds the author's next turn and editorial source material.
    const { context: _qaContext, ...shared } = result as typeof result & { context?: unknown };
    const evidence = { ...shared, output: result.output.slice(-2500), phase, observedAt: this.now(),
      attempt: job.attempt_count, checkDigest: job.check_digest };
    this.db.prepare('UPDATE engineering_delivery SET evidence=? WHERE owner_id=? AND report_id=? AND attempt=? AND cancel_requested_at IS NULL')
      .run(JSON.stringify(evidence),this.owner,job.report_id,job.attempt);
    if (phase !== 'before_execution' && job.attempt_count > 0) this.db.prepare(`UPDATE engineering_delivery_attempts
      SET state=?,evidence=?,finished_at=? WHERE owner_id=? AND report_id=? AND attempt=?`)
      .run(result.passed ? 'verified' : 'failed_check', JSON.stringify(evidence), this.now(), this.owner, job.report_id, job.attempt_count);
    return evidence;
  }

  private artifactExclusions(job:Job,workspace:string) {
    if (job.artifact_exclusions != null) return JSON.parse(job.artifact_exclusions) as string[];
    const editorial=engineeringScope.parse(JSON.parse(job.goal)).editorial;
    const target=editorial && this.db.prepare('SELECT workspace FROM projects WHERE owner_id=? AND id=?').get(this.owner,editorial.projectId);
    const path=target ? relativePath(resolve(workspace),resolve(String(target.workspace),'drafts')) : null;
    const exclusions=path && !path.startsWith('..'+sep) && path !== '..' && !path.startsWith(sep) ? [path.split(sep).join('/')] : [];
    job.artifact_exclusions=JSON.stringify(exclusions);
    this.db.prepare('UPDATE engineering_delivery SET artifact_exclusions=? WHERE owner_id=? AND report_id=? AND artifact_exclusions IS NULL')
      .run(job.artifact_exclusions,this.owner,job.report_id);
    return exclusions;
  }

  private async verifiedCheck(job: Job, scope: Scope, workspace: string, signal?: AbortSignal,
    phase: 'dispatch' | 'execution' = 'execution') {
    this.eligible(job,phase);
    if (!job.check_digest || await digest(join(workspace,scope.check!)).catch(() => null) !== job.check_digest)
      throw new Error(`验收文件 ${scope.check} 被改动或删除了，结果不能作数。`);
    const savedQA = job.qa_snapshot ? JSON.parse(job.qa_snapshot) as EmployeeSnapshot : null;
    const qa = savedQA ? { ...savedQA,memories:this.team.memories.recall(savedQA.id,job.project_id) } : null;
    if (!qa || !job.employee_id || qa.id === job.employee_id) throw new Error('缺少与作者独立的具名QA');
    const artifactDigest = await engineeringArtifactDigest(workspace,signal,this.artifactExclusions(job,workspace));
    const requestId = 'qa-' + randomUUID();
    const context:EngineeringQAContext = { employeeId:qa.id,authorEmployeeId:job.employee_id,snapshot:qa,requestId,
      reportId:job.report_id,attempt:job.attempt,artifactDigest,sessionId:null,permissions:'verify_only' };
    this.db.prepare(`INSERT INTO engineering_qa_requests
      (owner_id,request_id,report_id,attempt,employee_id,snapshot,workspace,check_path,check_digest,artifact_digest,state,context,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,'running',?,?)`).run(this.owner,requestId,job.report_id,job.attempt,qa.id,JSON.stringify(qa),workspace,
        scope.check!,job.check_digest,artifactDigest,JSON.stringify(context),this.now());
    return this.runQA(requestId,job,scope.check!,workspace,job.check_digest,context,signal,phase);
  }

  private async runQA(requestId:string,job:Job,check:string,workspace:string,checkDigest:string,context:EngineeringQAContext,
    signal?:AbortSignal,phase:'dispatch'|'execution'='execution') {
    try {
      this.eligible(job,phase);
      if (await digest(join(workspace,check)).catch(() => null) !== checkDigest
        || await engineeringArtifactDigest(workspace,signal,this.artifactExclusions(job,workspace)) !== context.artifactDigest) throw new Error('QA受检版本已变化');
      const result = await this.registeredCheck(job,workspace,check,signal,context);
      signal?.throwIfAborted();
      this.eligible(job,phase);
      if (await digest(join(workspace,check)).catch(() => null) !== checkDigest
        || await engineeringArtifactDigest(workspace,signal,this.artifactExclusions(job,workspace)) !== context.artifactDigest) throw new Error('QA期间受检版本已变化，旧结论失效');
      const evidence = { ...result,output:result.output.slice(-2500),qaEmployeeId:context.employeeId,authorEmployeeId:context.authorEmployeeId,
        qaRequestId:requestId,artifactDigest:context.artifactDigest,reviewRound:job.attempt,checkDigest,context };
      this.db.prepare('UPDATE engineering_qa_requests SET state=?,evidence=?,finished_at=? WHERE owner_id=? AND request_id=?')
        .run(result.passed ? 'passed' : 'failed',JSON.stringify(evidence),this.now(),this.owner,requestId);
      return evidence;
    } catch (error) {
      const cancelled = this.db.prepare('SELECT cancel_requested_at FROM engineering_delivery WHERE owner_id=? AND report_id=?').get(this.owner,job.report_id)?.cancel_requested_at != null;
      this.db.prepare('UPDATE engineering_qa_requests SET state=?,evidence=?,finished_at=? WHERE owner_id=? AND request_id=?')
        .run(cancelled ? 'cancelled' : signal?.aborted ? 'unknown' : 'stale',JSON.stringify({ reason:String((error as Error).message ?? error) }),this.now(),this.owner,requestId);
      throw error;
    }
  }

  private async registeredCheck(job:Job,workspace:string,check:string,signal:AbortSignal|undefined,context:EngineeringQAContext) {
    const registry=this.config.workspaces;
    if (!registry) return this.check(workspace,check,signal,context);
    const operationId='qa:'+context.requestId,taskRef='engineering:'+job.report_id;
    const prepared=registry.beginSession({operationId,employeeId:context.employeeId,scopeKind:'project',projectId:job.project_id,
      taskRef,executionRef:operationId,attempt:job.attempt,backend:'tool',cwd:workspace,mode:'new',
      contextDigest:createHash('sha256').update(JSON.stringify(context)).digest('hex'),contextSnapshot:context,
      independentReview:true,authorEmployeeId:context.authorEmployeeId,
      capabilities:{persistent:false,historyReadable:false,resumable:false,openable:false,reason:'deterministic_qa_check'}});
    if (prepared.status==='denied' || prepared.status==='waiting') throw new Error('独立检查暂不可执行：'+prepared.reason);
    if (prepared.status==='replayed') {
      const saved=prepared.receipt.outputRef && registry.readArtifact(prepared.receipt.outputRef);
      if (!saved || saved.status!=='read' || saved.encoding!=='utf8') throw new Error('原检查回执需核对');
      const value=JSON.parse(saved.content) as {passed?:unknown;output?:unknown};
      if (typeof value.passed!=='boolean' || typeof value.output!=='string') throw new Error('原检查回执格式不完整');
      return {passed:value.passed,output:value.output};
    }
    const {session}=prepared;
    const scope={projectId:job.project_id,employeeId:context.employeeId,sessionRef:session.sessionRef,taskRef,storage:'registry' as const};
    const prefix=`engineering/${job.report_id}/checks/${context.requestId}`;
    let launched=false,returned=false;
    try {
      const input=registry.saveArtifact({...scope,operationId:operationId+':input',relativePath:prefix+'/input.json',
        content:JSON.stringify({check,context},null,2)+'\n',mediaType:'application/json'});
      const launch=registry.markLaunching(session.sessionRef,{operationId});
      if (launch.status!=='ready') throw new Error(launch.status==='replayed'?'check_already_recorded':launch.reason);
      launched=true;
      const result=await this.check(workspace,check,signal,context);
      returned=true;
      const output=registry.saveArtifact({...scope,operationId:operationId+':output',relativePath:prefix+'/output.json',
        content:JSON.stringify(result,null,2)+'\n',mediaType:'application/json'});
      const finished=registry.finishSession(session.sessionRef,{operationId,outcome:'completed',outputRef:output.id,
        checkpoint:{inputRef:input.id},evidence:{requestId:context.requestId,artifactDigest:context.artifactDigest,passed:result.passed}});
      if (finished.status==='denied') throw new Error(finished.reason);
      return result;
    } catch(error) {
      registry.finishSession(session.sessionRef,{operationId,outcome:launched && !returned?'unknown':'failed',
        reason:String((error as Error).message ?? error).slice(0,2000)});
      throw error;
    }
  }

  async requestQA(raw:unknown) {
    const input = qaRequestInput.parse(raw);
    const requestDigest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    if (input.operationId) {
      const old = this.db.prepare('SELECT request_id,request_digest,employee_id,state FROM engineering_qa_requests WHERE owner_id=? AND operation_id=?').get(this.owner,input.operationId);
      if (old) return old.request_digest === requestDigest ? { status:'queued' as const,requestId:String(old.request_id),qaEmployeeId:String(old.employee_id),state:String(old.state),duplicate:true }
        : { status:'denied' as const,reason:'operation_payload_conflict' };
    }
    const job = this.db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=?
      AND state IN ('done','review','blocked','unverified','returned') AND cancel_requested_at IS NULL`).get(this.owner,input.reportId,input.attempt) as Job|undefined;
    if (!job || !job.employee_id) return { status:'denied' as const,reason:'delivery_not_reviewable' };
    const assigned = this.team.resolveRecipient({ employeeId:input.employeeId,teamId:input.teamId,role:'qa',excludeEmployeeIds:[job.employee_id] });
    if (assigned.status !== 'resolved') return assigned;
    const scope = engineeringScope.parse(JSON.parse(job.goal));
    const check = input.check ?? scope.check;
    if (!check) return { status:'denied' as const,reason:'check_required' };
    let workspace:string;
    try { const root = this.eligible(job,'execution'); const path = job.worktree ?? scope.checkout ?? root;
      workspace=this.config.workspaces?.resolveProjectPath(job.project_id,path) ?? path;
      if (workspace !== root) await prepareWorktree(root,workspace,'',false);
    } catch { return { status:'denied' as const,reason:'delivery_workspace_not_available' }; }
    const artifactDigest = await engineeringArtifactDigest(workspace,undefined,this.artifactExclusions(job,workspace));
    if (input.expectedArtifactDigest && input.expectedArtifactDigest !== artifactDigest) return { status:'denied' as const,reason:'artifact_version_changed' };
    const checkDigest = await digest(join(workspace,check)).catch(() => null);
    if (!checkDigest) return { status:'denied' as const,reason:'check_not_found' };
    if (check === scope.check && job.check_digest && job.check_digest !== checkDigest) return { status:'denied' as const,reason:'approved_check_changed' };
    const requestId = 'qa-' + randomUUID();
    const snapshot = this.team.snapshot(assigned.employeeId,undefined,job.project_id)!;
    const context:EngineeringQAContext = { employeeId:assigned.employeeId,authorEmployeeId:job.employee_id,snapshot,requestId,
      reportId:job.report_id,attempt:job.attempt,artifactDigest,sessionId:null,permissions:'verify_only' };
    return this.governance.departmentTransaction(() => {
      if (input.operationId) {
        const old=this.db.prepare('SELECT request_id,request_digest,employee_id FROM engineering_qa_requests WHERE owner_id=? AND operation_id=?').get(this.owner,input.operationId);
        if (old) return old.request_digest === requestDigest ? {status:'queued' as const,requestId:String(old.request_id),qaEmployeeId:String(old.employee_id),duplicate:true}
          : {status:'denied' as const,reason:'operation_payload_conflict'};
      }
      if (!this.db.prepare(`SELECT 1 FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=? AND cancel_requested_at IS NULL
        AND state IN ('done','review','blocked','unverified','returned')`).get(this.owner,job.report_id,job.attempt)) return {status:'denied' as const,reason:'delivery_not_reviewable'};
      const current=this.team.resolveRecipient({employeeId:assigned.employeeId,teamId:assigned.teamId,role:'qa',excludeEmployeeIds:[job.employee_id!]});
      if (current.status !== 'resolved') return current;
    this.db.prepare(`INSERT INTO engineering_qa_requests
      (owner_id,request_id,report_id,attempt,employee_id,team_id,snapshot,workspace,check_path,check_digest,artifact_digest,state,context,created_at,operation_id,request_digest)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'queued',?,?,?,?)`).run(this.owner,requestId,job.report_id,job.attempt,assigned.employeeId,assigned.teamId ?? null,
        JSON.stringify(snapshot),workspace,check,checkDigest,artifactDigest,JSON.stringify(context),this.now(),input.operationId ?? null,requestDigest);
      return {status:'queued' as const,requestId,qaEmployeeId:assigned.employeeId,leadEmployeeId:job.employee_id,artifactDigest};
    });
  }

  private async nextQA(signal?:AbortSignal) {
    const request = this.db.prepare("SELECT * FROM engineering_qa_requests WHERE owner_id=? AND state='queued' ORDER BY created_at,rowid LIMIT 1").get(this.owner);
    if (!request || this.controllers.has(String(request.report_id))) return false;
    const job = this.db.prepare('SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=? AND cancel_requested_at IS NULL')
      .get(this.owner,request.report_id,request.attempt) as Job|undefined;
    if (!job || ['queued','running','interrupted','awaiting_worker'].includes(job.state)) {
      this.db.prepare("UPDATE engineering_qa_requests SET state='stale',finished_at=? WHERE owner_id=? AND request_id=?").run(this.now(),this.owner,request.request_id);
      return true;
    }
    if (!this.db.prepare("UPDATE engineering_qa_requests SET state='running' WHERE owner_id=? AND request_id=? AND state='queued'")
      .run(this.owner,request.request_id).changes) return false;
    const stopped = new AbortController();
    this.controllers.set(job.report_id,stopped);
    try {
      const context = JSON.parse(String(request.context)) as EngineeringQAContext;
      context.snapshot = { ...context.snapshot,memories:this.team.memories.recall(context.employeeId,job.project_id) };
      this.db.prepare('UPDATE engineering_qa_requests SET context=? WHERE owner_id=? AND request_id=?').run(JSON.stringify(context),this.owner,request.request_id);
      const result = await this.runQA(String(request.request_id),job,String(request.check_path),String(request.workspace),String(request.check_digest),
        context,signal ? AbortSignal.any([signal,stopped.signal]) : stopped.signal);
      this.recordEvidence(job,result,'recovery');
      const state = result.passed ? (job.owner_review_required ? 'review' : 'done') : 'returned';
      this.governance.departmentTransaction(() => {
        const current = this.db.prepare('SELECT attempt,cancel_requested_at FROM engineering_delivery WHERE owner_id=? AND report_id=?').get(this.owner,job.report_id);
        if (!current || current.attempt !== job.attempt || current.cancel_requested_at != null) return;
        this.db.prepare('UPDATE engineering_delivery SET state=?,artifact_digest=?,detail=?,finished_at=? WHERE owner_id=? AND report_id=?')
          .run(state,result.artifactDigest,result.passed ? '独立QA通过' : '独立QA未通过，退回原作者继续',this.now(),this.owner,job.report_id);
        this.db.prepare("UPDATE engineering_editorial_handoffs SET material_state='stale' WHERE owner_id=? AND report_id=? AND source_digest IS NOT ?").run(this.owner,job.report_id,result.artifactDigest);
        this.governance.reportFromDepartment(this.owner,{ reportId:String(request.request_id),projectId:job.project_id,department:'engineering',
          kind:state === 'done' ? 'result' : state === 'review' ? 'review' : 'blocked',factKey:'delivery-'+job.report_id,causationId:job.report_id,
          evidenceRefs:[job.report_id,String(request.request_id)],urgency:'digest',createdAt:this.now(),
          summary:result.passed ? '具名QA已复核当前交付版本。' : '具名QA复核未通过，原工程师继续负责修复。' });
      });
    } catch { /* The immutable QA request records stale/unknown evidence; do not replay the author. */ }
    finally {
      this.controllers.delete(job.report_id);
      this.confirmLocalCancellation(job);
    }
    return true;
  }

  cancel(raw:unknown) {
    const input = z.strictObject({ reportId:id,attempt:z.number().int().positive(),note:z.string().trim().max(4000).optional() }).parse(raw);
    const job = this.db.prepare('SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=?').get(this.owner,input.reportId,input.attempt) as Job|undefined;
    if (!job) return false;
    if (job.cancel_requested_at != null) return true;
    const inFlight = this.controllers.has(job.report_id) || ['running','interrupted','unknown_start','awaiting_worker','draining'].includes(job.state);
    this.governance.departmentTransaction(() => {
      this.db.prepare('UPDATE engineering_delivery SET cancel_requested_at=?,state=?,exit_confirmed=?,retry_at=NULL,wait_reason=?,detail=? WHERE owner_id=? AND report_id=?')
        .run(this.now(),inFlight ? 'draining' : 'cancelled',inFlight ? 0 : 1,'cancelled',input.note ?? '老板取消本委托',this.owner,job.report_id);
      this.db.prepare("UPDATE engineering_qa_requests SET state=CASE WHEN state='running' THEN 'draining' ELSE 'cancelled' END,finished_at=? WHERE owner_id=? AND report_id=? AND state IN ('queued','running')")
        .run(this.now(),this.owner,job.report_id);
    });
    for (const session of this.config.workspaces?.sessions({taskRef:'engineering:'+job.report_id}) ?? []) {
      for (const use of session.uses.filter(item=>item.state==='prepared'))
        this.config.workspaces!.cancelPrepared(session.sessionRef,{operationId:use.operationId,reason:'engineering_work_cancelled'});
    }
    this.controllers.get(job.report_id)?.abort(new Error('老板取消本委托'));
    return true;
  }

  private confirmLocalCancellation(job:Job) {
    this.db.prepare("UPDATE engineering_delivery SET state='cancelled',exit_confirmed=1,finished_at=? WHERE owner_id=? AND report_id=? AND cancel_requested_at IS NOT NULL AND state='draining'")
      .run(this.now(),this.owner,job.report_id);
  }

  private async recordArtifact(job: Job, scope: Scope, workspace: string) {
    const artifactDigest = await engineeringArtifactDigest(workspace,undefined,this.artifactExclusions(job,workspace));
    const artifact = scope.baseCommit ? await engineeringArtifact(workspace,scope.baseCommit) : null;
    this.db.prepare('UPDATE engineering_delivery SET artifact_summary=?,artifact_digest=? WHERE owner_id=? AND report_id=? AND attempt=?')
      .run(artifact,artifactDigest,this.owner,job.report_id,job.attempt);
    this.db.prepare("UPDATE engineering_editorial_handoffs SET material_state='stale' WHERE owner_id=? AND report_id=? AND (source_attempt!=? OR source_digest IS NOT ?)")
      .run(this.owner,job.report_id,job.attempt,artifactDigest);
  }

  // An interrupted invocation is never replayed, even if its finite repair authorization has calls left.
  private async accept(job: Job, scope: Scope, workspace: string, said: string | undefined, signal?: AbortSignal,
    recover = false, completed = true) {
    this.eligible(job, 'execution');
    await this.recordArtifact(job,scope,workspace);
    // The agent's whole account goes into the report; the secretary reads it and tells the Owner in its own words.
    const note = said?.trim() ? '\n\n' + said.trim() : '';
    if (!scope.check) {
      this.db.prepare(`UPDATE engineering_delivery_attempts SET state=?,finished_at=?
        WHERE owner_id=? AND report_id=? AND attempt=?`).run(completed ? 'unverified' : 'unknown',
          this.now(), this.owner, job.report_id, job.attempt_count);
      if (!completed) return this.finish(job, 'blocked', `「${scope.goal}」agent 没有回话就结束了，不知道做到哪一步，没有自动重试。先看一眼项目现状。`);
      return this.finish(job, 'unverified', `「${scope.goal}」做完了，下面是 agent 的说明。${note}`);
    }
    const result = await this.verifiedCheck(job, scope, workspace, signal);
    this.recordEvidence(job, result, recover ? 'recovery' : 'after_execution');
    if (result.passed) return this.finish(job, 'done', `「${scope.goal}」做完了，${scope.check} 跑过了。${recover ? '本次仅核对中断后的项目状态。' : ''}${note}`);
    if (job.attempt === 1 && !recover && completed && scope.continuation && job.attempt_count < maxAttempts(scope)) {
      this.db.prepare("UPDATE engineering_delivery SET state='queued',retry_at=NULL,wait_reason=NULL WHERE owner_id=? AND report_id=?")
        .run(this.owner, job.report_id);
      return;
    }
    const reason = job.attempt > 1 && completed && !recover ? '本轮仅授权一次人工退回后的续办。' : recover ? '上次调用中断，仅核对现状，不自动重新派发。'
      : !completed ? 'agent 没有回话就结束了，没有自动重试。'
      : scope.continuation ? `已用完本次授权的 ${maxAttempts(scope)} 次调用。` : '本次仅授权一次调用。';
    this.finish(job, 'blocked', `「${scope.goal}」${scope.check} 没跑过。${reason}${note}\n\n测试输出末尾：\n${result.output.slice(-1500)}`);
    if ((scope.employeeId || job.requested_session) && completed && !recover) this.db.prepare("UPDATE engineering_delivery SET state='returned' WHERE owner_id=? AND report_id=? AND state='blocked'").run(this.owner,job.report_id);
  }

  private prepareTaskSession(job:Job,scope:Scope,agent:Agent,workspace:string,context:EngineeringContext,
    selectedSessionId:string|null,attempt:number):TrackedEngineeringTurn|undefined {
    const registry=this.config.workspaces;
    if (!registry) return;
    if (!job.employee_id) throw new Error('旧工程单尚未关联实际员工，需先明确接手人');
    const operationId=`engineering:${job.report_id}:${attempt}`,taskRef=`engineering:${job.report_id}`;
    // Patrol also uses parent_request_id to reference a Goal or Commitment.
    // Only actual WorkRequest IDs are subject to WorkRequest acceptance checks.
    const workRequest=job.parent_request_id && this.db.prepare(
      'SELECT 1 FROM work_requests WHERE owner_id=? AND project_id=? AND id=?'
    ).get(this.owner,job.project_id,job.parent_request_id);
    const input:SessionInput={operationId,employeeId:job.employee_id,scopeKind:'project',projectId:job.project_id,taskRef,
      ...(workRequest?{workRequestId:job.parent_request_id!}:{}),executionRef:operationId,attempt,backend:agent.kind,cwd:workspace,
      mode:'auto',contextDigest:createHash('sha256').update(JSON.stringify({goal:scope.goal,check:scope.check,
        checkDigest:job.check_digest,projectVersion:job.project_version,employee:context.employee,memories:context.memories})).digest('hex'),
      contextSnapshot:context};
    const known=registry.sessions({taskRef}).find(item=>item.nativeSessionId===selectedSessionId && item.backend===agent.kind);
    const requested=job.requested_session ? sessionRequest.parse(JSON.parse(job.requested_session)) : null;
    const prepared=selectedSessionId && requested?.mode==='resume' && !known
      ? registry.adoptProjectSession(input,{nativeSessionId:selectedSessionId,sourceRef:job.report_id,
        capabilities:nativeSessionCapabilities(selectedSessionId)}) : registry.beginSession(input);
    if (prepared.status==='denied' || prepared.status==='waiting') throw new Error('工程会话暂不可执行：'+prepared.reason);
    if (prepared.status==='replayed') {
      if (prepared.receipt.outcome!=='completed' || !prepared.receipt.outputRef) throw new Error('原工程执行需要核对，未重复调用');
      const output=registry.readArtifact(prepared.receipt.outputRef);
      if (output.status!=='read' || output.encoding!=='utf8') throw new Error('原工程输出暂不可读取');
      return {session:prepared.session,operationId,replayed:output.content};
    }
    return {session:prepared.session,operationId};
  }

  private async invokeTaskSession(job:Job,agent:Agent,workspace:string,prompt:string,signal:AbortSignal,
    record:RecordUsage,turn:EngineeringTurn,tracked:TrackedEngineeringTurn|undefined) {
    const registry=this.config.workspaces;
    if (!registry || !tracked) return this.run(agent,workspace,prompt,signal,record,turn);
    const {session,operationId}=tracked;
    const scope={projectId:job.project_id,employeeId:job.employee_id!,sessionRef:session.sessionRef,
      taskRef:`engineering:${job.report_id}`,storage:'registry' as const};
    const prefix=`engineering/${job.report_id}/attempt-${job.attempt_count}`;
    let launched=false,inputRef:string|undefined,raw='',native:NativeSessionReceipt|undefined;
    const retainNative=()=>{
      if (raw) registry.saveArtifact({...scope,operationId:operationId+':native-output',
        relativePath:prefix+'/native-output.txt',content:raw,mediaType:'text/plain'});
      if (native) registry.saveArtifact({...scope,operationId:operationId+':native-receipt',
        relativePath:prefix+'/native-receipt.json',content:JSON.stringify(native,null,2)+'\n',mediaType:'application/json'});
    };
    try {
      const input=JSON.stringify({prompt,context:turn.context},null,2)+'\n';
      const inputDigest=createHash('sha256').update(input).digest('hex');
      inputRef=registry.saveArtifact({...scope,operationId:operationId+':input:'+inputDigest,
        relativePath:prefix+'/input-'+inputDigest+'.json',content:input,mediaType:'application/json'}).id;
      const launch=registry.markLaunching(session.sessionRef,{operationId});
      if (launch.status!=='ready') throw new Error('工程执行尚不能启动：'+(launch.status==='replayed'?'already_recorded':launch.reason));
      launched=true;
      const onNative:AgentSessionTurn['onNative']=receipt=>{
        const result=registry.recordNative(session.sessionRef,{...receipt,operationId});
        if (result.status==='denied') throw new Error(result.reason);
        native=receipt;
      };
      const observed=Object.assign((stdout:string)=>{raw=stdout;record(stdout);},{callId:record.callId});
      const result=await this.run(agent,workspace,prompt,signal,observed,{...turn,sessionId:session.nativeSessionId,cwd:session.cwd,onNative});
      if (typeof result==='object' && result.sessionId) onNative({backend:agent.kind,cwd:session.cwd,nativeSessionId:result.sessionId,
        capabilities:nativeSessionCapabilities(result.sessionId)});
      const text=typeof result==='string'?result:result?.text;
      retainNative();
      const output=text===undefined?undefined:registry.saveArtifact({...scope,operationId:operationId+':output',
        relativePath:prefix+'/output.txt',content:text,mediaType:'text/plain'});
      const finished=registry.finishSession(session.sessionRef,{operationId,outcome:text===undefined?'unknown':'completed',outputRef:output?.id,
        checkpoint:{inputRef},evidence:{departmentCallId:record.callId ?? null,reportId:job.report_id,attempt:job.attempt_count}});
      if (finished.status==='denied') throw new Error(finished.reason);
      return result;
    } catch(error) {
      try { retainNative(); } catch { /* Preserve the original uncertainty even if evidence cannot be written. */ }
      // A local CLI that already exited (for example refused its working directory) has a known end.
      registry.finishSession(session.sessionRef,{operationId,outcome:launched && !processExited(error)?'unknown':'failed',checkpoint:{inputRef},
        reason:String((error as Error).message ?? error).slice(0,2000)});
      throw error;
    }
  }

  private reconcileStoppedSessions(job:Job,independentChecksStopped=false) {
    const registry=this.config.workspaces;
    if (!registry) return;
    for (const session of registry.sessions({taskRef:`engineering:${job.report_id}`})) {
      // The author's worker PID proves nothing about a separately running QA process.
      // Only an explicit whole-job stop confirmation may release those unknown checks.
      if (session.backend==='tool' && !independentChecksStopped) continue;
      for (const use of session.uses.filter(item=>['prepared','launching','unknown'].includes(item.state))) {
        const result=use.state==='prepared'
          ? registry.finishSession(session.sessionRef,{operationId:use.operationId,outcome:'failed',reason:'stopped_before_native_launch'})
          : registry.reconcileSession(session.sessionRef,{operationId:use.operationId,processStopped:true,
            evidence:`工程恢复已核对原 worker 停止；report=${job.report_id}, pid=${job.worker_pid ?? 'owner-confirmed'}。后续独立核验不代表原调用成功。`});
        if (result.status==='denied') throw new Error(result.reason);
      }
    }
  }

  async next(signal?: AbortSignal) {
    if (this.controllers.size >= 2 || signal?.aborted) return false;
    if (await this.nextQA(signal)) return true;
    const inFlight = [...this.active.values()];
    const query = `SELECT * FROM engineering_delivery WHERE owner_id=? AND (state IN ('queued','interrupted')
      OR (state IN ('awaiting_worker','awaiting_resource') AND retry_at<=?)
      OR (state='awaiting_resource' AND json_extract(goal,'$.continuation.expiresAt')<=?))`;
    const args = [this.owner, this.now(), this.now()];
    const candidates = this.db.prepare(query + ' ORDER BY rowid').iterate(...args);
    let job: Job | undefined;
    // Secretary work in the same project may run side by side when it is in different checkouts.
    const placed = (item: Job) => { const goal = JSON.parse(item.goal); return goal.baseCommit ? 'worktree' : goal.checkout ?? ''; };
    for (const row of candidates) {
      const candidate = row as Job;
      if (!this.active.has(candidate.report_id) && inFlight.every(other => (other.employee_id !== candidate.employee_id
        && JSON.parse(other.goal).baseCommit && JSON.parse(candidate.goal).baseCommit)
        || (other.requested_session && candidate.requested_session && (other.project_id !== candidate.project_id
          || placed(other) !== placed(candidate) || (placed(other) && placed(other) === 'worktree'))))) { job = candidate; break; }
    }
    if (!job) return false;
    return this.executeJob(job, signal);
  }

  private async executeJob(job: Job, signal?: AbortSignal) {
    this.active.set(job.report_id,job);
    const cancelled = new AbortController();
    this.controllers.set(job.report_id,cancelled);
    signal = signal ? AbortSignal.any([signal,cancelled.signal]) : cancelled.signal;
    let invoked = false;
    try {
      const recovering = ['interrupted','awaiting_worker'].includes(job.state);
      let workspace = this.eligible(job, recovering ? 'execution' : 'dispatch');
      const scope = engineeringScope.parse(JSON.parse(job.goal));
      const root = workspace;
      if (scope.checkout) workspace = await prepareWorktree(root,
        this.config.workspaces?.resolveProjectPath(job.project_id,scope.checkout) ?? scope.checkout, '', false);
      if (scope.baseCommit) {
        const existingWorktree=job.worktree;
        if (!job.worktree) {
          const database = String(this.db.prepare('PRAGMA database_list').get()?.file || '');
          if (!database) throw new Error('独立工作区需要持久数据库');
          job.worktree = join(database + '.worktrees',job.report_id);
          this.db.prepare('UPDATE engineering_delivery SET worktree=? WHERE owner_id=? AND report_id=?').run(job.worktree,this.owner,job.report_id);
        }
        const worktree=existingWorktree && this.config.workspaces
          ? this.config.workspaces.resolveProjectPath(job.project_id,existingWorktree) : job.worktree;
        workspace = await prepareWorktree(workspace,worktree,scope.baseCommit,job.attempt_count === 0,scope.branch);
        if (recovering && !job.exit_confirmed) {
          if (!job.worker_pid) {
            this.finish(job,'unknown_start','启动回执缺失。请在执行主机确认 worker 已停止，再核对原工作区。');
            return true;
          }
          let alive = true;
          try { process.kill(job.worker_pid,0); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') alive = false; }
          if (alive) {
            this.db.prepare("UPDATE engineering_delivery SET state='awaiting_worker',retry_at=? WHERE owner_id=? AND report_id=?")
              .run(this.now()+5000,this.owner,job.report_id);
            return true;
          }
        }
        if (recovering) {
          this.db.prepare('UPDATE engineering_delivery SET exit_confirmed=1,checkout=? WHERE owner_id=? AND report_id=?')
            .run(await checkoutReference(workspace),this.owner,job.report_id);
        }
      }
      if (recovering && this.config.workspaces && !scope.baseCommit && !job.exit_confirmed) {
        if (!job.worker_pid) {
          this.finish(job,'unknown_start','启动回执缺失。请在执行主机确认 worker 已停止，再核对原工作区。');
          return true;
        }
        let alive=true;
        try { process.kill(job.worker_pid,0); } catch(error) { if ((error as NodeJS.ErrnoException).code==='ESRCH') alive=false; }
        if (alive) {
          this.db.prepare("UPDATE engineering_delivery SET state='awaiting_worker',retry_at=? WHERE owner_id=? AND report_id=?")
            .run(this.now()+5000,this.owner,job.report_id);
          return true;
        }
        this.db.prepare('UPDATE engineering_delivery SET exit_confirmed=1,checkout=? WHERE owner_id=? AND report_id=?')
          .run(await checkoutReference(workspace),this.owner,job.report_id);
      }
      if (recovering) {
        // The agent may or may not have finished; check what is there instead of asking it again.
        this.reconcileStoppedSessions(job);
        if (!scope.check) throw new Error(`「${scope.goal}」的 agent 调用被中断，没有验收测试，无法确认结果，请查看项目目录。`);
        await this.accept(job, scope, workspace, '上次调用被中断，以下是项目当前状态的验收结果。', signal, true);
        return true;
      }
      if ((job.attempt === 1 || scope.parentExplorationId) && job.attempt_count >= maxAttempts(scope)) throw new Error('已达到本次授权的 Agent 调用次数上限');
      const savedEmployee:EmployeeSnapshot|null = job.employee_snapshot ? JSON.parse(job.employee_snapshot) : this.employeeSnapshot(job.employee_id,job.project_id);
      const employee = savedEmployee ? { ...savedEmployee,memories:this.team.memories.recall(savedEmployee.id,job.project_id) } : null;
      if (employee && !job.employee_snapshot) {
        this.db.prepare('UPDATE engineering_delivery SET employee_snapshot=? WHERE owner_id=? AND report_id=?')
          .run(JSON.stringify(employee),this.owner,job.report_id);
      }
      let handoff = '';
      if (job.attempt > 1) {
        const prior = this.db.prepare(`SELECT runtime,detail,evidence,checkout FROM engineering_attempt_history
          WHERE owner_id=? AND report_id=? AND attempt=?`).get(this.owner, job.report_id, job.attempt - 1);
        if (!prior || await checkoutReference(workspace) !== this.mappedCheckout(job.project_id,prior.checkout))
          throw new Error('工作区、分支或提交已变化，请先核对上次交付。');
        handoff = '\n上次交付和老板的评审意见。先核对工作区已有产物，再按原目标继续。\n' + JSON.stringify(prior);
      }
      if (scope.check) {
        if (!job.check_digest) {
          job.check_digest = await digest(join(workspace, scope.check)).catch(() => { throw new Error('验收文件不存在：' + scope.check); });
          this.db.prepare('UPDATE engineering_delivery SET check_digest=? WHERE owner_id=? AND report_id=?')
            .run(job.check_digest, this.owner, job.report_id);
        }
        const before = await this.verifiedCheck(job, scope, workspace, signal, 'dispatch');
        this.recordEvidence(job, before, 'before_execution');
        if (before.passed && job.attempt === 1) {
          await this.recordArtifact(job,scope,workspace);
          // Before the first call a pass is not this authorization's work. After a failed call, a later pass is.
          this.finish(job, 'done', job.attempt_count
            ? `「${scope.goal}」第 ${job.attempt_count} 次调用结束时 ${scope.check} 未通过，派发下一次调用前复核已通过，停止后续调用。`
            : `「${scope.goal}」在调用 Agent 前已通过 ${scope.check}，未启动新的执行，也不将既有结果计作本轮新交付。`);
          return true;
        }
      }
      const workspaces = await this.config.discover?.() ?? [];
      signal?.throwIfAborted();
      this.eligible(job);
      const sessions = workspaces.find(item => resolve(item.workspace) === resolve(scope.checkout ? root : workspace))?.sessions ?? [];
      const requested = job.requested_session ? sessionRequest.parse(JSON.parse(job.requested_session)) : null;
      let selection = requested
        ? requestedSelection(requested, sessions)
        : continuation(sessions, this.governance.sessionPins(this.owner).find(pin => pin.projectId === job.project_id),
          this.governance.workspaceSettings(this.owner).sessionReuseMaxAgeMs, this.now());
      if (this.config.workspaces && requested?.mode!=='resume') {
        // Directory discovery is not an employee/task ownership claim. The registry may resume this task below.
        selection={mode:'new',reason:'employee_task_context',lastActiveAt:null};
      }
      let sessionCwd: string | undefined;
      const preferred = job.requested_runtime ?? employee?.runtime ?? undefined;
      if (!requested && selection.mode === 'resume' && (job.requested_runtime || (preferred && preferred !== selection.tool))) {
        selection = { mode: 'new', reason: 'employee_runtime_selected', lastActiveAt: selection.lastActiveAt };
      }
      if (selection.mode === 'resume') {
        const chosen = selection;
        sessionCwd = sessionDirectory(sessions.find(item => item.tool === chosen.tool && item.sessionId === chosen.sessionId)?.path, workspace);
        // A session from a linked worktree or another checkout edits files that acceptance does not check; a new
        // session in the workspace receives the project context instead.
        if (!sessionCwd) selection = { mode: 'new', reason: 'session_outside_workspace', lastActiveAt: chosen.lastActiveAt,
          ...(chosen.missingPin ? { missingPin: chosen.missingPin } : {}) };
      }
      const fallback = this.agent(preferred ?? employee?.defaultRuntime ?? undefined);
      const agent = selection.mode === 'resume'
        ? this.config.agentFor?.(selection.tool) ?? (fallback?.kind === selection.tool ? fallback : undefined) : fallback;
      if (!agent || (selection.mode === 'resume' && agent.kind !== selection.tool))
        throw new Error('所选工程会话的 Agent 在本机不可用；未改用其他工具或启动替代调用');
      const sessionId = selection.mode === 'resume' ? selection.sessionId : null;
      if (sessionId !== null && !validSessionId(sessionId)) throw new Error('工程会话 ID 无效');
      const stopped = new AbortController();
      const executionSignal = signal ? AbortSignal.any([signal, stopped.signal]) : stopped.signal;
      let watcher: ReturnType<typeof setInterval> | undefined;
      let reply: EngineeringReply | undefined;
      try {
        reply = await departmentCall(this.db, this.owner, job.project_id, 'engineering', agent.kind, this.checkQuota, async record => {
          executionSignal.throwIfAborted();
          this.eligible(job);
          if (scope.check && await digest(join(workspace, scope.check)).catch(() => null) !== job.check_digest)
            throw new Error(`验收文件 ${scope.check} 在派发前已变化`);
          this.eligible(job);
          const attempt = job.attempt_count + 1;
          // Quota admission may have awaited a provider while the Owner withdrew memory. Preserve the
          // accepted role/instructions, but refresh advisory memory at the actual execution boundary.
          const context=await engineeringContext(this.db,this.owner,job.project_id,workspace,selection,agent.kind,
            this.previous(job),this.now(),executionSignal,employee);
          this.eligible(job);
          if (employee) employee.memories=this.team.memories.recall(employee.id,job.project_id);
          context.employee=employee;
          const tracked=this.prepareTaskSession(job,scope,agent,sessionCwd ?? workspace,context,sessionId,attempt);
          if (tracked?.replayed!==undefined) return {text:tracked.replayed,sessionId:tracked.session.nativeSessionId};
          const actualSessionId=tracked?tracked.session.nativeSessionId:sessionId;
          if (tracked) {
            context.session=actualSessionId ? {mode:'resume',tool:agent.kind,sessionId:actualSessionId,lastActiveAt:tracked.session.updatedAt,
              reason:'employee_task_session',agent:agent.kind} : {mode:'new',reason:'employee_task_context',lastActiveAt:null,agent:agent.kind};
            const {digest:_old,...snapshot}=context;
            context.digest=createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
          }
          this.governance.departmentTransaction(() => {
            const changed = this.db.prepare(`UPDATE engineering_delivery SET state='running',attempt_count=?,retry_at=NULL,wait_reason=NULL,exit_confirmed=0,worker_pid=NULL,actual_runtime=NULL,checkout=NULL
              WHERE owner_id=? AND report_id=? AND attempt_count=? AND state IN ('queued','awaiting_resource')`)
              .run(attempt, this.owner, job.report_id, job.attempt_count);
            if (!changed.changes) throw new Error('本次工程交付已被其他执行占用');
            if (employee && job.accepted_at === null) {
              const receipt = this.governance.reportFromDepartment(this.owner, { reportId: 'accepted-' + job.report_id,
                projectId: job.project_id, department: 'engineering', kind: 'accepted', factKey: 'accepted-' + job.report_id,
                causationId: job.report_id, evidenceRefs: [job.report_id], createdAt: this.now(), urgency: 'digest',
                summary: employee.name + '已接单「' + scope.goal + '」，下一步在项目目录执行并提交评审。' });
              if (receipt.status === 'denied') throw new Error(receipt.reason);
              this.db.prepare('UPDATE engineering_delivery SET accepted_at=? WHERE owner_id=? AND report_id=?')
                .run(this.now(), this.owner, job.report_id);
            }
            this.db.prepare(`INSERT INTO engineering_delivery_attempts
              (owner_id,report_id,attempt,agent,session_id,context,state,started_at,employee_snapshot) VALUES (?,?,?,?,?,?,'running',?,?)`)
              .run(this.owner, job.report_id, attempt, agent.kind, actualSessionId, JSON.stringify(context), this.now(), employee && JSON.stringify(employee));
          });
          job.attempt_count = attempt;
          invoked = true;
          watcher = setInterval(() => {
            try { this.eligible(job, 'execution'); } catch (error) { stopped.abort(error); }
          }, 100);
          const authorizedScope = job.attempt > 1 ? { ...scope, continuation: undefined } : scope;
          // The employee's role and applicable memories are already part of the context notes.
          const prompt = deliveryPrompt(authorizedScope, { ...context, employee: employee ?? context.employee }, attempt) + handoff;
          return this.invokeTaskSession(job,agent,workspace,prompt,executionSignal,record,{sessionId:actualSessionId,cwd:sessionCwd,context,
            started: pid => {
              this.db.prepare(`UPDATE engineering_delivery SET actual_runtime=?,worker_pid=? WHERE owner_id=? AND report_id=?
                AND attempt=? AND attempt_count=? AND state='running'`).run(agent.kind, pid ?? null, this.owner, job.report_id, job.attempt, attempt);
            },
            recordSession: actual => {
              if (validSessionId(actual)) this.db.prepare(`UPDATE engineering_delivery_attempts SET resulting_session_id=?
                WHERE owner_id=? AND report_id=? AND attempt=?`).run(actual, this.owner, job.report_id, attempt);
            } },tracked);
        }, this.now);
      } finally { if (watcher) clearInterval(watcher); }
      this.eligible(job, 'execution');
      signal?.throwIfAborted();
      const said = typeof reply === 'string' ? reply : reply?.text;
      const resultingSessionId = typeof reply === 'object' && validSessionId(reply.sessionId) ? reply.sessionId : null;
      this.db.prepare(`UPDATE engineering_delivery_attempts SET resulting_session_id=coalesce(?,resulting_session_id),state='returned',finished_at=?
        WHERE owner_id=? AND report_id=? AND attempt=?`).run(resultingSessionId, this.now(), this.owner, job.report_id, job.attempt_count);
      if (employee && reply !== undefined) {
        const checkout = await checkoutReference(workspace);
        this.db.prepare("UPDATE engineering_delivery SET exit_confirmed=1,checkout=? WHERE owner_id=? AND report_id=? AND attempt=?")
          .run(checkout, this.owner, job.report_id, job.attempt);
      }
      await this.accept(job, scope, workspace, said, signal, false, reply !== undefined);
    } catch (error) {
      if (signal?.aborted) return true;
      if (!invoked && isDepartmentUnavailable(error)) {
        try {
          this.eligible(job);
          this.db.prepare("UPDATE engineering_delivery SET state='awaiting_resource',retry_at=?,wait_reason=? WHERE owner_id=? AND report_id=?")
            .run(Math.max(this.now() + 1000, error.retryAt), error.reason, this.owner, job.report_id);
        } catch (changed) { this.finish(job, 'blocked', String((changed as Error).message ?? changed).slice(0, 650)); }
      } else {
        if (invoked) this.db.prepare(`UPDATE engineering_delivery_attempts SET state='unknown',finished_at=?
          WHERE owner_id=? AND report_id=? AND attempt=? AND state IN ('running','returned')`)
          .run(this.now(), this.owner, job.report_id, job.attempt_count);
        this.finish(job, 'blocked', String((error as Error).message ?? error).slice(0, 650));
      }
    } finally {
      this.active.delete(job.report_id);
      this.controllers.delete(job.report_id);
      this.confirmLocalCancellation(job);
    }
    return true;
  }

  overview(projectId?: string) {
    const rows = this.db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=?${projectId ? ' AND project_id=?' : ''}
      ORDER BY rowid DESC LIMIT 50`).all(...(projectId ? [this.owner, projectId] : [this.owner])) as unknown as Job[];
    return rows.map(job => {
      const last = this.db.prepare(`SELECT * FROM engineering_delivery_attempts WHERE owner_id=? AND report_id=?
        ORDER BY attempt DESC LIMIT 1`).get(this.owner, job.report_id);
      const scope = engineeringScope.parse(JSON.parse(job.goal));
      const dependencies = this.db.prepare(`SELECT h.draft_id AS draftId,h.project_id AS projectId,h.employee_id AS leadEmployeeId,
        h.material_state AS materialState,j.state,j.stage,j.reason,a.reviewer_employee_id AS reviewerEmployeeId,
        a.cancellation_state AS cancellationState,a.exit_confirmed AS exitConfirmed FROM engineering_editorial_handoffs h
        JOIN operations_draft_jobs j ON j.owner_id=h.owner_id AND j.draft_id=h.draft_id
        LEFT JOIN operations_draft_assignments a ON a.owner_id=h.owner_id AND a.draft_id=h.draft_id
        WHERE h.owner_id=? AND h.report_id=?`).all(this.owner,job.report_id);
      const pendingDependency = dependencies.find(item => item.cancellationState === 'draining' || item.cancellationState === 'unknown'
        || (item.cancellationState !== 'cancelled' && item.state !== 'complete'));
      const overallState = job.state !== 'done' ? job.state : pendingDependency ? 'waiting_dependency'
        : scope.editorial && !dependencies.length ? 'waiting_handoff' : 'done';
      return { reportId: job.report_id, projectId: job.project_id, goal: scope.goal, state: job.state, attempts: job.attempt_count,
        attempt:job.attempt,leadEmployeeId:job.employee_id,teamId:job.team_id,qaEmployeeId:job.qa_employee_id,
        artifactDigest:job.artifact_digest,requireOwnerReview:Boolean(job.owner_review_required),cancelRequestedAt:job.cancel_requested_at,
        correlationId:job.correlation_id,parentRequestId:job.parent_request_id,overallState,dependencies,
        qaRequests:this.db.prepare(`SELECT request_id AS requestId,employee_id AS employeeId,attempt,state,artifact_digest AS artifactDigest,
          evidence,created_at AS createdAt,finished_at AS finishedAt FROM engineering_qa_requests WHERE owner_id=? AND report_id=? ORDER BY created_at DESC,rowid DESC LIMIT 10`)
          .all(this.owner,job.report_id).map(({evidence,...row}) => ({...row,evidence:evidence ? JSON.parse(String(evidence)) : null})),
        reviewRound: job.attempt, maxAttempts: maxAttempts(scope), expiresAt: scope.continuation?.expiresAt ?? null, retryAt: job.retry_at,
        waitReason: job.wait_reason, evidence: job.evidence ? JSON.parse(job.evidence) : null,
        lastAttempt: last ? { attempt: Number(last.attempt), agent: String(last.agent), sessionId: last.session_id,
          resultingSessionId: last.resulting_session_id, context: JSON.parse(String(last.context)), state: last.state,
          employee: last.employee_snapshot ? JSON.parse(String(last.employee_snapshot)) : null,
          evidence: last.evidence ? JSON.parse(String(last.evidence)) : null, startedAt: last.started_at, finishedAt: last.finished_at } : null };
    });
  }
}

/** The directory to resume a session in: where it was started, if that is the workspace or inside it. */
function sessionDirectory(path: string | undefined, workspace: string) {
  if (!path) return;
  try {
    const real = realpathSync(path), root = realpathSync(workspace);
    return real === root || real.startsWith(root.endsWith(sep) ? root : root + sep) ? real : undefined;
  } catch { return; }
}

function cost(scope: Scope) { return scope.continuation ? `最多 ${scope.continuation.maxAttempts} 次 agent 调用（含首轮）` : '一次 agent 调用'; }

function plan(scope: Scope) {
  return (scope.baseCommit ? '从提交 ' + scope.baseCommit.slice(0,12) + ' 创建独立 Git 工作区，' : '在项目目录里执行，') + '续接所选会话或携带项目上下文新开会话，分支和提交由 Agent 处理'
    + (scope.check ? `，用 ${scope.check} 独立验收。` : '。未配置独立验收，输出仅记为未验收。')
    + (scope.continuation ? `只在验收失败时继续，${cost(scope)}，${new Date(scope.continuation.expiresAt).toISOString()} 到期；通过立即停止。` : '');
}

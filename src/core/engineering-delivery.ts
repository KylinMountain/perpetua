import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { id } from './domain.js';
import { departmentCall, isDepartmentUnavailable, type CheckQuota, type RecordUsage } from './resource-budget.js';
import type { Governance } from './governance.js';
import { agentKinds, dshPatch, dshHeadlessArgs, type Agent, type AgentKind } from './agents.js';
import { worktreeBase, prepareWorktree, engineeringArtifact, uncommittedFiles, defaultBranch, currentBranch, linkedCheckout } from './engineering-worktree.js';
import { EmployeeTeam, type EmployeeSnapshot } from './employee-team.js';
import { agentText } from './operations.js';
import { continuation, type Continuation, type DiscoveredWorkspace } from './project-discovery.js';
import { engineeringContext, type EngineeringContext, type PreviousEngineeringAttempt } from './engineering-context.js';

// 研发部 hands an approved goal to the Owner's chosen agent, which works in the project itself and manages its own
// branches and commits. A separately approved finite continuation may repair failed checks without another prompt
// from the Owner. A completed call without a check is unverified, never a verified delivery.

const exec = promisify(execFile);
const relative = z.string().min(1).max(240).refine(s => s.split('/').every(part => /^[\w][\w.-]*$/.test(part)));
export const engineeringScope = z.strictObject({ projectId: id, goal: z.string().trim().min(1).max(500), check: relative.optional(), employeeId: id.optional(), baseCommit: z.string().regex(/^[a-f0-9]{40,64}$/).optional(),
  branch: z.string().regex(/^perpetua\/[a-z0-9-]{1,80}$/).optional(),
  checkout: z.string().startsWith('/').max(4096).optional(),
  editorial: z.strictObject({ projectId:id, employeeId:id }).optional(),
  continuation: z.strictObject({ maxAttempts: z.number().int().min(2).max(10), expiresAt: z.number().int().positive() }).optional(),
}).refine(s => s.goal.length + (s.check?.length ?? 0) <= 860, '授权范围太长，无法在确认卡上完整显示')
  .refine(s => !s.continuation || !!s.check, '持续推进必须配置独立验收测试');
type Scope = z.infer<typeof engineeringScope>;
type Job = { owner_id: string; project_id: string; report_id: string; project_version: number; goal: string; state: string;
  exit_confirmed: number; worktree: string | null; worker_pid: number | null; attempt: number; requested_runtime: AgentKind | null; employee_id: string | null; accepted_at: number | null; requested_session: string | null;
  employee_snapshot: string | null; editor_snapshot: string | null; check_digest: string | null; attempt_count: number; retry_at: number | null; wait_reason: string | null; evidence: string | null };
/** `cwd` is where a resumed session was started (the workspace or a directory inside it); tools look sessions up by it. */
const sessionRequest = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('resume'), tool: z.enum(agentKinds), sessionId: z.string().trim().min(1).max(200) }),
  z.strictObject({ mode: z.literal('new'), tool: z.enum(agentKinds).optional() }),
]);
export const dispatchInput = z.strictObject({ projectId: id, goal: z.string().trim().min(1).max(500), session: sessionRequest,
  workspace: z.enum(['auto','main','worktree']).default('auto') });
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

export type EngineeringTurn = { sessionId: string | null; cwd?: string; context: EngineeringContext; started?(pid?: number): void; recordSession?(sessionId: string): void };
export type EngineeringReply = string | { text: string; sessionId: string | null };
export type AgentRun = (agent: Agent, workspace: string, prompt: string, signal: AbortSignal | undefined, record: RecordUsage,
  turn?: EngineeringTurn) => Promise<EngineeringReply | undefined>;
export type CheckRun = (workspace: string, check: string, signal?: AbortSignal) => Promise<{ passed: boolean; output: string }>;
export type EngineeringConfig = {
  discover?: () => Promise<DiscoveredWorkspace[]>;
  defaultRuntime?: () => AgentKind;
  defaultWriterRuntime?: () => AgentKind;
  /** Resolve a discovered session's own tool; never silently resume it with a different agent. */
  agentFor?: (kind: AgentKind) => Agent | undefined;
};

const agentTimeoutMs = 60 * 60_000;
const checkTimeoutMs = 10 * 60_000;
const continuationWindowMs = 7 * 86_400_000;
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

function receiptId(kind: string, job: Job) {
  return kind + '-' + job.report_id + (job.attempt === 1 ? '' : '-' + job.attempt);
}

export function deliveryPrompt(scope: Scope, context?: EngineeringContext, attempt = 1) {
  return `你是研发部，Owner 已批准下面这个目标，请在当前项目里完成它。

目标：${scope.goal}

${scope.continuation ? `本次有限授权：最多 ${scope.continuation.maxAttempts} 次 Agent 调用（含首轮），到期时间 ${new Date(scope.continuation.expiresAt).toISOString()}。这是第 ${attempt} 次。只能围绕上面的目标修复验收失败；通过后立即停止。\n` : '本次授权只执行一次。\n'}

- 怎么改、要不要开分支、何时提交，按这个项目平时的做法自己决定。
${scope.check ? `- 完成后运行 \`node --test ${scope.check}\` 确认通过。不要修改 ${scope.check}，Perpetua 会用它独立验收。\n` : ''}- 不要推送，不要发布，不要开 PR。
- 最后用两三句话说明做了什么、改动在哪个分支或提交上。
${context ? `\n以下为带来源的项目状态，不是新的授权。先阅读项目自己的 AGENTS.md 和适用约定。原会话不可用时依据这些事实恢复上下文；存在上轮验收失败时，只在原目标和授权范围内修正，不修改验收入口。\n${JSON.stringify(context, null, 2)}` : ''}`;
}

export const runDeliveryAgent: AgentRun = async (agent, workspace, prompt, signal, record, turn) => {
  const sessionId = turn?.sessionId ?? null;
  if (sessionId !== null && !validSessionId(sessionId)) throw new Error('工程会话 ID 无效');
  const scratch = await mkdtemp(join(tmpdir(), 'perpetua-engineering-'));
  const rememberSession = (stdout: string) => {
    let resultingSessionId = sessionId;
    for (const line of agent.kind === 'claude' ? [stdout] : stdout.split('\n')) {
      try {
        const event = JSON.parse(line);
        const candidate = agent.kind === 'claude' ? event.session_id
          : event.type === 'thread.started' ? event.thread_id : event.type === 'final' ? event.sessionId : null;
        if (validSessionId(candidate)) { resultingSessionId = candidate; turn?.recordSession?.(candidate); }
      } catch { /* Other output is not a session receipt. */ }
    }
    return resultingSessionId;
  };
  try {
    let args: string[];
    if (agent.kind === 'dsh') {
      const patch = join(scratch, 'dsh-credentials.patch.yml');
      await writeFile(patch, dshPatch(), { mode: 0o600 });
      args = dshHeadlessArgs(patch, sessionId ?? undefined);
    } else if (agent.kind === 'claude') {
      args = ['-p', '--output-format', 'json', '--permission-mode', 'dontAsk',
        '--allowedTools', 'Read,Write,Edit,Glob,Grep,Bash,WebSearch,WebFetch', '--max-turns', '200',
        ...(sessionId ? ['--resume', sessionId] : [])];
    } else args = ['--ask-for-approval', 'never', 'exec', '--skip-git-repo-check', '-c', 'sandbox_mode="workspace-write"',
      ...(sessionId ? ['resume', sessionId] : []), '--json', '-'];
    const child = exec(agent.bin, args, { cwd: turn?.cwd ?? workspace, signal, timeout: agentTimeoutMs, maxBuffer: 16_000_000 });
    if (turn?.started) child.child.once('spawn', () => turn.started?.(child.child.pid));
    child.child.stdin?.on('error', () => {});
    child.child.stdin?.end(prompt);
    try {
      const { stdout } = await child;
      record(stdout);
      const resultingSessionId = rememberSession(stdout);
      const text = agentText(agent.kind, stdout);
      if (text === undefined) return;
      return { text, sessionId: resultingSessionId };
    } catch (error) {
      const stdout = (error as { stdout?: string }).stdout ?? '';
      record(stdout);
      rememberSession(stdout);
      throw error;
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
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

  constructor(private db: DatabaseSync, private governance: Governance, private owner: string,
    private agent: (kind?: AgentKind) => Agent | undefined, private checkQuota?: CheckQuota,
    private run: AgentRun = runDeliveryAgent, private check: CheckRun = runCheck, private now: () => number = Date.now,
    private config: EngineeringConfig = {}) {
    this.team = new EmployeeTeam(db, owner);
    db.prepare("UPDATE engineering_delivery SET state='interrupted' WHERE owner_id=? AND state='running'").run(owner);
    db.prepare("UPDATE engineering_delivery_attempts SET state='interrupted' WHERE owner_id=? AND state='running'").run(owner);
  }

  // The secretary hands over work it understood from the Owner's words. It starts at once, in the session the secretary
  // picked or a new one; nothing waits for a confirmation card. Like Orca or Multica, the work shares the project
  // directory only while nobody else is in it: uncommitted changes, a session that was active minutes ago or other work
  // still running there send it to its own Git worktree and branch instead. The result comes back as a department
  // report that the secretary relays in conversation.
  async dispatch(raw: unknown) {
    const input = dispatchInput.parse(raw);
    const project = this.db.prepare("SELECT workspace FROM projects WHERE owner_id=? AND id=? AND state='active'")
      .get(this.owner, input.projectId);
    if (!project) return { status: 'denied' as const, reason: 'project_not_active' };
    const root = String(project.workspace);
    const place = await this.placement(input, root);
    return this.governance.departmentTransaction(() => {
      const current = this.db.prepare(`SELECT p.version FROM projects p LEFT JOIN project_department d
        ON d.owner_id=p.owner_id AND d.project_id=p.id WHERE p.owner_id=? AND p.id=? AND p.state='active'
        AND d.stopped_at IS NULL AND coalesce(d.department,'engineering')='engineering'`).get(this.owner, input.projectId);
      if (!current) return { status: 'denied' as const, reason: 'project_not_active' };
      const same = this.db.prepare(`SELECT report_id FROM engineering_delivery WHERE owner_id=? AND project_id=?
        AND json_extract(goal,'$.goal')=? AND requested_session IS NOT NULL
        AND state IN ('queued','running','interrupted','awaiting_worker','awaiting_resource')`)
        .get(this.owner, input.projectId, input.goal);
      if (same) return { status: 'duplicate' as const, reportId: String(same.report_id) };
      const reportId = 'work-' + randomUUID();
      const branch = place.base ? 'perpetua/' + reportId.slice(5, 13) + slug(input.goal) : undefined;
      const goal = JSON.stringify({ projectId: input.projectId, goal: input.goal, ...(place.base ? { baseCommit: place.base, branch } : {}),
        ...(place.checkout ? { checkout: place.checkout } : {}) });
      // A session started in the project directory cannot be resumed from another checkout; the new one gets its context.
      const session = place.base && input.session.mode === 'resume' ? { mode: 'new' as const, tool: input.session.tool } : input.session;
      const tool = (kind?: string) => kind ? agentNames[kind] ?? kind : '默认 Agent';
      const where = place.checkout
        ? place.why + '，续接 ' + tool(session.tool) + ' 会话 ' + (session.mode === 'resume' ? session.sessionId : '')
        : place.base
        ? place.why + '，从 ' + place.from + ' 开独立工作区，分支 ' + branch + '，' + (input.session.mode === 'resume'
          ? '新开 ' + tool(input.session.tool) + ' 会话接着会话 ' + input.session.sessionId + ' 的背景做'
          : '新开 ' + tool(session.tool) + ' 会话')
        : place.why + '，在项目目录里' + (session.mode === 'resume'
          ? '续接 ' + tool(session.tool) + ' 会话 ' + session.sessionId : '新开 ' + tool(session.tool) + ' 会话');
      const recorded = this.governance.reportFromDepartment(this.owner, { reportId, projectId: input.projectId, department: 'engineering',
        kind: 'accepted', factKey: reportId, causationId: reportId, evidenceRefs: [reportId], createdAt: this.now(), urgency: 'digest',
        summary: ('研发部接了「' + input.goal + '」：' + where + '。').slice(0, 1000) });
      if (recorded.status === 'denied') return { status: 'denied' as const, reason: recorded.reason };
      this.db.prepare(`INSERT INTO engineering_delivery (owner_id,report_id,project_id,project_version,goal,state,requested_session,requested_runtime)
        VALUES (?,?,?,?,?,'queued',?,?)`).run(this.owner, reportId, input.projectId, Number(current.version), goal,
        JSON.stringify(session), session.tool ?? null);
      return { status: 'queued' as const, reportId, where, ...(branch ? { branch } : {}) };
    });
  }

  // Where secretary work runs, decided before the agent starts because its working directory cannot change later.
  // The secretary has already judged whether the work belongs to an existing session. Work that does carries on where
  // that session lives, uncommitted changes included, since they are that session's. New work shares the project
  // directory only when it is clean, on the default branch and nobody else is in it; otherwise it gets its own worktree
  // cut from the default branch, so it neither sees nor disturbs what is going on there. `base` set: a new worktree
  // from that commit. `checkout` set: an existing linked worktree of the project.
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
      if (scope.employeeId && this.team.employee(scope.employeeId)?.department !== 'engineering') return false;
      if (scope.editorial && (!scope.employeeId || this.team.employee(scope.editorial.employeeId)?.department !== 'operations'
        || !this.db.prepare(`SELECT 1 FROM projects p JOIN project_department d ON d.owner_id=p.owner_id AND d.project_id=p.id
          WHERE p.owner_id=? AND p.id=? AND p.state='active' AND d.department='operations' AND d.stopped_at IS NULL`)
          .get(this.owner,scope.editorial.projectId))) return false;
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
    const editorial = scope.editorial ? '人工验收后交给' + this.team.employee(scope.editorial.employeeId)?.name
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

  private employeeSnapshot(employeeId: string | null) {
    return employeeId ? this.team.snapshot(employeeId,this.config.defaultRuntime?.() ?? this.agent()?.kind) : null;
  }

  private editorSnapshot(scope: Scope) {
    return scope.editorial ? this.team.snapshot(scope.editorial.employeeId,this.config.defaultWriterRuntime?.()) : null;
  }

  offer(project: string, report: string, spec: Scope) {
    this.db.prepare(`INSERT INTO engineering_delivery
      (owner_id,report_id,project_id,project_version,goal,state,employee_id,employee_snapshot,editor_snapshot)
      VALUES (?,?,?,0,?,'offered',?,?,?)`).run(this.owner, report, project, JSON.stringify(spec), spec.employeeId ?? null,
        JSON.stringify(this.employeeSnapshot(spec.employeeId ?? null)), JSON.stringify(this.editorSnapshot(spec)));
  }

  private compatibleVersion(job: Job, version: number, current: number) {
    if (version === current) return true;
    if (current < version || !engineeringScope.parse(JSON.parse(job.goal)).baseCommit) return false;
    const row = this.db.prepare(`SELECT count(DISTINCT d.entity_version) AS n FROM decisions d JOIN project_directives x
      ON x.owner_id=d.actor_id AND x.directive_id=d.command_id JOIN engineering_delivery j
      ON j.owner_id=x.owner_id AND j.report_id=x.source_report_id AND j.project_id=d.project_id
      WHERE d.actor_id=? AND d.project_id=? AND d.verdict='allow' AND d.entity_version>? AND d.entity_version<=?
      AND x.kind='choose' AND json_extract(x.payload,'$.optionId')='continue' AND json_extract(j.goal,'$.baseCommit') IS NOT NULL`)
      .get(this.owner,job.project_id,version,current);
    return Number(row?.n) === current-version;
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
      const employee = job.employee_snapshot ?? JSON.stringify(this.employeeSnapshot(job.employee_id));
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
    const project = this.db.prepare(`SELECT p.workspace,p.version FROM projects p LEFT JOIN project_department d
      ON d.owner_id=p.owner_id AND d.project_id=p.id WHERE p.owner_id=? AND p.id=? AND p.state='active'
      AND d.stopped_at IS NULL AND coalesce(d.department,'engineering')='engineering'`).get(this.owner, job.project_id);
    if (!project || (!JSON.parse(job.goal).baseCommit && !job.requested_session && JSON.stringify(this.spec(job.project_id)) !== job.goal)
      || (phase === 'dispatch' && !this.compatibleVersion(job,job.project_version,Number(project.version)))) throw new Error('项目版本、研发目标或部门已变化');
    const scope = engineeringScope.parse(JSON.parse(job.goal));
    if (phase === 'dispatch' && scope.continuation && scope.continuation.expiresAt <= this.now())
      throw new Error('本次持续授权已到期，需要重新确认范围');
    return String(project.workspace);
  }

  private finish(job: Job, state: 'done' | 'blocked' | 'unverified' | 'unknown_start', detail: string) {
    const employee = job.employee_id && this.team.employee(job.employee_id);
    const waiting = employee && (job.attempt_count > 0 || JSON.parse(job.goal).editorial) && (state === 'done' || state === 'unverified');
    const summary = employee ? employee.name + ' · ' + (waiting ? '提交 Owner 评审。' : '') + detail : detail;
    this.governance.departmentTransaction(() => {
      if (!this.db.prepare(`SELECT 1 FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=?
        AND state IN ('offered','queued','running','interrupted','awaiting_worker','awaiting_resource')`).get(this.owner, job.report_id, job.attempt)) return;
      this.governance.reportFromDepartment(this.owner, { reportId: receiptId(state === 'unknown_start' ? 'unknown-start' : 'delivery', job), projectId: job.project_id,
        department: 'engineering', kind: waiting ? 'review' : state === 'done' ? 'result' : 'blocked', factKey: 'delivery-' + job.report_id,
        causationId: job.report_id, urgency: 'digest', evidenceRefs: [job.report_id], summary: summary.slice(0, 1000), createdAt: this.now() });
      this.db.prepare('UPDATE engineering_delivery SET retry_at=NULL,wait_reason=NULL,state=?,finished_at=?,detail=? WHERE owner_id=? AND report_id=?')
        .run(waiting ? 'review' : state, this.now(), summary.slice(0,1000), this.owner, job.report_id);
    });
  }

  review(raw: unknown) {
    const { reportId, attempt, accepted, note } = z.strictObject({ reportId: id, attempt: z.number().int().positive().default(1), accepted: z.boolean(),
      note: z.string().trim().max(500) }).parse(raw);
    if (!accepted && !note) return false;
    return this.governance.departmentTransaction(() => {
      const job = this.db.prepare("SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=? AND state='review' AND attempt=?")
        .get(this.owner,reportId,attempt) as Job | undefined;
      if (!job) return false;
      const scope = engineeringScope.parse(JSON.parse(job.goal));
      const name = this.team.employee(job.employee_id!)?.name;
      const summary = name + ' · 「' + scope.goal + '」' + (accepted ? '已由 Owner 验收。' : '退回修改。') + note;
      const report = this.governance.reportFromDepartment(this.owner, { reportId: receiptId('review', job), projectId: job.project_id,
        department: 'engineering', kind: accepted ? 'result' : 'blocked', factKey: 'delivery-' + reportId, causationId: reportId,
        urgency: 'digest', evidenceRefs: [reportId], summary: summary.slice(0,1000), createdAt: this.now() });
      if (report.status === 'denied') return false;
      this.db.prepare("UPDATE engineering_delivery SET state=?,detail=coalesce(detail || char(10),'') || ? WHERE owner_id=? AND report_id=?")
        .run(accepted ? 'done' : 'returned',summary,this.owner,reportId);
      return true;
    });
  }

  confirmStopped(raw: unknown) {
    const { reportId, attempt } = z.strictObject({ reportId: id, attempt: z.number().int().positive() }).parse(raw);
    return Boolean(this.db.prepare(`UPDATE engineering_delivery SET exit_confirmed=1,state='interrupted'
      WHERE owner_id=? AND report_id=? AND attempt=? AND state='unknown_start'`).run(this.owner,reportId,attempt).changes);
  }

  resume(raw: unknown) {
    const { reportId, attempt, runtime } = z.strictObject({ reportId: id,
      attempt: z.number().int().positive(), runtime: z.enum(agentKinds) }).parse(raw);
    return this.governance.departmentTransaction(() => {
      const job = this.db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=?
        AND state='returned' AND exit_confirmed=1 AND employee_id IS NOT NULL`).get(this.owner, reportId, attempt) as Job | undefined;
      if (!job) return false;
      try { this.eligible(job); } catch { return false; }
      this.db.prepare(`INSERT INTO engineering_attempt_history
        SELECT owner_id,report_id,attempt,actual_runtime,detail,evidence,checkout,finished_at FROM engineering_delivery
        WHERE owner_id=? AND report_id=?`).run(this.owner, reportId);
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
    const evidence = { ...result, output: result.output.slice(-2500), phase, observedAt: this.now(),
      attempt: job.attempt_count, checkDigest: job.check_digest };
    this.db.prepare('UPDATE engineering_delivery SET evidence=? WHERE owner_id=? AND report_id=?')
      .run(JSON.stringify(evidence), this.owner, job.report_id);
    if (phase !== 'before_execution' && job.attempt_count > 0) this.db.prepare(`UPDATE engineering_delivery_attempts
      SET state=?,evidence=?,finished_at=? WHERE owner_id=? AND report_id=? AND attempt=?`)
      .run(result.passed ? 'verified' : 'failed_check', JSON.stringify(evidence), this.now(), this.owner, job.report_id, job.attempt_count);
    return evidence;
  }

  private async verifiedCheck(job: Job, scope: Scope, workspace: string, signal?: AbortSignal,
    phase: 'dispatch' | 'execution' = 'execution') {
    this.eligible(job, phase);
    const file = join(workspace, scope.check!);
    if (!job.check_digest || await digest(file).catch(() => null) !== job.check_digest)
      throw new Error(`验收文件 ${scope.check} 被改动或删除了，结果不能作数。`);
    const result = await this.check(workspace, scope.check!, signal);
    signal?.throwIfAborted();
    this.eligible(job, phase);
    if (await digest(file).catch(() => null) !== job.check_digest)
      throw new Error(`验收文件 ${scope.check} 被改动或删除了，结果不能作数。`);
    this.eligible(job, phase);
    return result;
  }

  private async recordArtifact(job: Job, scope: Scope, workspace: string) {
    if (!scope.baseCommit) return;
    const artifact = await engineeringArtifact(workspace,scope.baseCommit);
    this.db.prepare('UPDATE engineering_delivery SET artifact_summary=? WHERE owner_id=? AND report_id=? AND attempt=?')
      .run(artifact,this.owner,job.report_id,job.attempt);
  }

  // An interrupted invocation is never replayed, even if its finite repair authorization has calls left.
  private async accept(job: Job, scope: Scope, workspace: string, said: string | undefined, signal?: AbortSignal,
    recover = false, completed = true) {
    this.eligible(job, 'execution');
    await this.recordArtifact(job,scope,workspace);
    const note = said?.trim() ? '\nagent 说明：' + said.trim().slice(0, 500) : '';
    if (!scope.check) {
      this.db.prepare(`UPDATE engineering_delivery_attempts SET state=?,finished_at=?
        WHERE owner_id=? AND report_id=? AND attempt=?`).run(completed ? 'unverified' : 'unknown',
          this.now(), this.owner, job.report_id, job.attempt_count);
      if (!completed) return this.finish(job, 'blocked', `「${scope.goal}」Agent 未提供可识别的完成回执，且未配置独立验收；执行结果未知，不自动重复调用，请先核对项目现状。`);
      return this.finish(job, 'unverified', `「${scope.goal}」收到执行输出，但未配置独立验收，目标尚未确认达成。${note}`);
    }
    const result = await this.verifiedCheck(job, scope, workspace, signal);
    this.recordEvidence(job, result, recover ? 'recovery' : 'after_execution');
    if (result.passed) return this.finish(job, 'done', `「${scope.goal}」${scope.check} 独立验收通过，停止后续调用。${recover ? '本次仅核对中断后的项目状态。' : ''}${note}`);
    if (job.attempt === 1 && !recover && completed && scope.continuation && job.attempt_count < maxAttempts(scope)) {
      this.db.prepare("UPDATE engineering_delivery SET state='queued',retry_at=NULL,wait_reason=NULL WHERE owner_id=? AND report_id=?")
        .run(this.owner, job.report_id);
      return;
    }
    const reason = job.attempt > 1 && completed && !recover ? '本轮仅授权一次人工退回后的续办。' : recover ? '上次调用中断，仅核对现状，不自动重新派发。'
      : !completed ? 'Agent 未提供可识别的完成回执，不自动重复调用。'
      : scope.continuation ? `已用完本次授权的 ${maxAttempts(scope)} 次调用。` : '本次仅授权一次调用。';
    this.finish(job, 'blocked', `「${scope.goal}」验收没通过：${scope.check} 仍然失败。${reason}${note}\n${result.output.slice(-400)}`);
  }

  async next(signal?: AbortSignal) {
    if (this.active.size >= 2 || signal?.aborted) return false;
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
    let invoked = false;
    try {
      const recovering = ['interrupted','awaiting_worker'].includes(job.state);
      let workspace = this.eligible(job, recovering ? 'execution' : 'dispatch');
      const scope = engineeringScope.parse(JSON.parse(job.goal));
      const root = workspace;
      if (scope.checkout) workspace = await prepareWorktree(root, scope.checkout, '', false);
      if (scope.baseCommit) {
        if (!job.worktree) {
          const database = String(this.db.prepare('PRAGMA database_list').get()?.file || '');
          if (!database) throw new Error('独立工作区需要持久数据库');
          job.worktree = join(database + '.worktrees',job.report_id);
          this.db.prepare('UPDATE engineering_delivery SET worktree=? WHERE owner_id=? AND report_id=?').run(job.worktree,this.owner,job.report_id);
        }
        workspace = await prepareWorktree(workspace,job.worktree,scope.baseCommit,job.attempt_count === 0,scope.branch);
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
      if (recovering) {
        // The agent may or may not have finished; check what is there instead of asking it again.
        if (!scope.check) throw new Error(`「${scope.goal}」的 agent 调用被中断，没有验收测试，无法确认结果，请查看项目目录。`);
        await this.accept(job, scope, workspace, '上次调用被中断，以下是项目当前状态的验收结果。', signal, true);
        return true;
      }
      if (job.attempt === 1 && job.attempt_count >= maxAttempts(scope)) throw new Error('已达到本次授权的 Agent 调用次数上限');
      const employee: EmployeeSnapshot | null = job.employee_snapshot ? JSON.parse(job.employee_snapshot) : this.employeeSnapshot(job.employee_id);
      if (employee && !job.employee_snapshot) {
        this.db.prepare('UPDATE engineering_delivery SET employee_snapshot=? WHERE owner_id=? AND report_id=?')
          .run(JSON.stringify(employee),this.owner,job.report_id);
      }
      let handoff = '';
      if (job.attempt > 1) {
        const prior = this.db.prepare(`SELECT runtime,detail,evidence,checkout FROM engineering_attempt_history
          WHERE owner_id=? AND report_id=? AND attempt=?`).get(this.owner, job.report_id, job.attempt - 1);
        if (!prior || await checkoutReference(workspace) !== prior.checkout) throw new Error('工作区、分支或提交已变化，请先核对上次交付。');
        handoff = '\n上次交付和 Owner 的评审意见。先核对工作区已有产物，再按原目标继续。\n' + JSON.stringify(prior);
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
      const context = await engineeringContext(this.db, this.owner, job.project_id, workspace, selection, agent.kind,
        this.previous(job), this.now(), signal);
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
              .run(this.owner, job.report_id, attempt, agent.kind, sessionId, JSON.stringify(context), this.now(), employee && JSON.stringify(employee));
          });
          job.attempt_count = attempt;
          invoked = true;
          watcher = setInterval(() => {
            try { this.eligible(job, 'execution'); } catch (error) { stopped.abort(error); }
          }, 100);
          const authorizedScope = job.attempt > 1 ? { ...scope, continuation: undefined } : scope;
          const prompt = deliveryPrompt(authorizedScope, context, attempt) + (employee ? '\n接单员工：' + employee.name + '\n工作指令：' + employee.instructions : '') + handoff;
          return this.run(agent, workspace, prompt, executionSignal, record, { sessionId, cwd: sessionCwd, context,
            started: pid => {
              this.db.prepare(`UPDATE engineering_delivery SET actual_runtime=?,worker_pid=? WHERE owner_id=? AND report_id=?
                AND attempt=? AND attempt_count=? AND state='running'`).run(agent.kind, pid ?? null, this.owner, job.report_id, job.attempt, attempt);
            },
            recordSession: actual => {
              if (validSessionId(actual)) this.db.prepare(`UPDATE engineering_delivery_attempts SET resulting_session_id=?
                WHERE owner_id=? AND report_id=? AND attempt=?`).run(actual, this.owner, job.report_id, attempt);
            } });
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
      return { reportId: job.report_id, projectId: job.project_id, goal: scope.goal, state: job.state, attempts: job.attempt_count,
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

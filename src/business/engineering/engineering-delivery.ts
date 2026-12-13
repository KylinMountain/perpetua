import { dispatchInput, editorialInput, sessionRequest } from '../../core/engineering-dispatch-contract.js';
export { dispatchInput, type EngineeringDispatchInput } from '../../core/engineering-dispatch-contract.js';
import { invalidateEngineeringHandoff, existingEngineeringHandoff, engineeringEditorialDependencies } from '../../core/engineering-editorial-handoff.js';
import { engineeringArtifactDigest } from '../../core/workspace-artifact-digest.js';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join, relative as relativePath, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { connectDshDesktop, dshReadWorktree, type DshDesktop, type DshWorktree } from '../../core/dsh-desktop.js';
import { readDshJournalTurn } from '../../core/dsh-journal-receipt.js';
import { claimDshReceiptCheck, dshReceiptCheckStatus, finishDshReceiptCheck, type DshCheckEvidence, type DshReceiptTarget } from '../../core/dsh-receipt-checks.js';
import { beginExecution, confirmedNativeActivitySql, executionAdmissionWaits, executionAttempt, recordExecution, revokeExecution, type ExecutionResource } from '../../core/execution-protocol.js';
import { localSlotReleaseGeneration } from '../../core/work-wakeup.js';
import { id } from '../../core/domain.js';
import { TicketIndex } from '../../core/tickets.js';
import { linkedKey, ticketReadyForSettlement, ticketSettlementAttempt, type PullRequest } from '../../core/ticket-pull-requests.js';
import { ticketBoard, ticketHistory } from '../../core/ticket-board.js';
import { DepartmentUnavailable, departmentCall, isDepartmentUnavailable, type CheckQuota, type RecordUsage } from '../../core/resource-budget.js';
import type { Governance } from '../../core/governance.js';
import { agentKinds, type Agent, type AgentKind } from '../../core/agents.js';
import { worktreeBase, prepareWorktree, prepareTicketWorkspace, removeTicketWorktree, ticketWorktreeDirectory, ticketWorktreePath, freshDefaultBranch,
  engineeringArtifact, engineeringWorktreeBaseline, defaultBranch, linkedCheckout, linkedWorktrees, ticketCleanupFootprint, ticketGitLayout, type EngineeringWorktreeBaseline } from './engineering-worktree.js';
import { EmployeeTeam, type EmployeeSnapshot } from '../../core/employee-team.js';
import { runAgentSession, nativeSessionCapabilities, processExited, type AgentSessionTurn, type NativeSessionReceipt } from '../../core/agent-session-runner.js';
import type { WorkspaceRegistry, SessionRecord, SessionInput } from '../../core/workspace-registry.js';
import { continuation, type Continuation, type DiscoveredWorkspace } from '../../core/project-discovery.js';
import { engineeringContext, type EngineeringContext, type PreviousEngineeringAttempt } from './engineering-context.js';
import { engineeringIssueStatus } from '../../core/issue-status.js';
import { engineeringSettings } from './engineering-settings.js';
import { TicketTimeline, ticketStatusOf, type TicketActor } from '../../core/ticket-timeline.js';

// 研发部 hands a goal to the Owner's chosen agent, which works in the project itself and manages its own branches and
// commits. Work moves through a status, not a check: queued → running → in_review (the agent's own account is back
// and waits for the Owner to look) → done when he says it is fine. If he wants changes, the same job goes back to
// queued and the agent continues in its own session with his words. Nothing is retried or verified automatically.

const exec = promisify(execFile);
// A plain object, not a strict one: rows stored before acceptance was removed may still carry check, qaEmployeeId,
// continuation or requireOwnerReview. Those keys are dropped when read and never acted on.
export const engineeringScope = z.object({ projectId: id, goal: z.string().trim().min(1).max(4000), employeeId: id.optional(), teamId:id.optional(), correlationId:id.optional(), parentRequestId:id.optional(), parentExplorationId:id.optional(), baseCommit: z.string().regex(/^[a-f0-9]{40,64}$/).optional(),
  // DSH allocates its own branch, which need not follow Perpetua's ticket naming. Keep it to an ordinary
  // branch name: it is recorded after DSH reports the checkout, shown to the Owner, and never used to create it.
  branch: z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9][A-Za-z0-9._\/-]*$/).optional(),
  checkout: z.string().startsWith('/').max(4096).optional(),
  ticketWorkspace: z.literal(true).optional(),
  dshOwnsWorktree: z.literal(true).optional(),
  agentCheckout: z.enum(['optional','required','main']).optional(),
  editorial: editorialInput.optional(),
});
type Scope = z.infer<typeof engineeringScope>;
const parseScope = (goal: string) => engineeringScope.parse(JSON.parse(goal));
/** What was asked, without where it runs: dispatch records the worktree mode and branch in the stored scope, so
 * duplicate checks compare this instead of the stored JSON. */
export const requestKey = (scope: Scope) => {
  const { agentCheckout:_mode, ticketWorkspace:_ticket, dshOwnsWorktree:_dsh, branch:_branch, ...request } = scope;
  return JSON.stringify(request);
};
type Job = { owner_id: string; project_id: string; report_id: string; project_version: number; goal: string; state: string;
  exit_confirmed: number; worktree: string | null; worker_pid: number | null; actual_runtime?:AgentKind|null; attempt: number; requested_runtime: AgentKind | null; employee_id: string | null; accepted_at: number | null; requested_session: string | null;
  employee_snapshot: string | null; editor_snapshot: string | null; attempt_count: number; retry_at: number | null; wait_reason: string | null;
  team_id:string|null; artifact_digest:string|null; artifact_exclusions:string|null; artifact_summary:string|null;
  cancel_requested_at:number|null; correlation_id:string|null; parent_request_id:string|null; operation_id:string|null; detail:string|null;
  pending_notes:string|null; ticket_key:string|null; closed_by?:string|null; finished_at?:number|null;
  worktree_removed_at?:number|null; worktree_kept?:string|null; worktree_checked_at?:number|null; worktree_branch?:string|null;
  worktree_head?:string|null };
type TrackedEngineeringTurn = { session:SessionRecord; operationId:string; replayed?:string };
type AttemptContext = EngineeringContext & { worktreeBaseline?: EngineeringWorktreeBaseline };
/** A kept worktree is looked at again after this long: the work may have been committed and pushed since. */
const worktreeRecheckMs = 10 * 60_000;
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
export type EngineeringConfig = {
  workspaces?: WorkspaceRegistry;
  observeDshTurn?: typeof readDshJournalTurn;
  connectDshWorktree?: () => Promise<DshDesktop|undefined>;
  /** How long a new DSH ticket waits for DSH Desktop before using a Perpetua worktree. */
  dshDesktopWaitMs?: number;
  readDshWorktree?: typeof dshReadWorktree;
  /** Upper bound on tickets running at once, below the Owner's setting (PERPETUA_LOCAL_SLOTS). */
  maxRunningCap?: number;
  discover?: () => Promise<DiscoveredWorkspace[]>;
  defaultRuntime?: () => AgentKind;
  defaultWriterRuntime?: () => AgentKind;
  /** Resolve a discovered session's own tool; never silently resume it with a different agent. */
  agentFor?: (kind: AgentKind) => Agent | undefined;
};

const agentTimeoutMs = 60 * 60_000;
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

/** Words he can add to one piece of work before it next runs. */
const maxPendingNotes = 20;

// The runner admits up to 64 MiB of stdout, while managed artifacts default to 32 MiB. Keep a bounded prefix as
// evidence: a large but successful turn must still record its reply, not fail into an unknown outcome (PP-00011).
const maxRetainedTurnBytes = 16 * 1024 * 1024;
function retainBounded(text: string, label: string) {
  const bytes = Buffer.byteLength(text);
  if (bytes <= maxRetainedTurnBytes) return text;
  const cap = Math.round(maxRetainedTurnBytes / 1024 / 1024);
  return Buffer.from(text).subarray(0, maxRetainedTurnBytes).toString('utf8')
    + `\n\n[${label}共 ${Math.round(bytes / 1024 / 1024)}MB，超过 ${cap}MB 的留存上限；这里只保留前 ${cap}MB。本轮回复仍以解析出的结果为准。]\n`;
}

function receiptId(kind: string, job: Job) {
  return kind + '-' + job.report_id + (job.attempt === 1 ? '' : '-' + job.attempt);
}

/** A revision carries the Owner's own words; `previous` is the last account, given only when the old session is gone.
 * `from` is where the job stood when he sent it on: blocked means his words supply what was missing, running means he
 * added them while the last attempt was still working, done means he reopened finished work. */
export type DeliveryRevision = { note: string; from?: string; previous?: string };

const revisionOpening: Record<string, string> = {
  blocked: '你上一轮卡住了，老板补上了缺的东西，接着做。',
  backlog: '这件事之前放下了，现在接着做。',
  running: '你上一轮做的时候，老板又追加了要求，接着做。',
  done: '这件事之前已经收尾，老板说还有问题，接着做。',
};

/** `added` are words he sent after this attempt was queued; they belong to this same attempt. */
export function deliveryPrompt(scope: Scope, context?: EngineeringContext, revision?: DeliveryRevision, added: string[] = [], ticketKey?: string) {
  const later = added.length ? '\n老板后来又说：\n' + added.map(note => '- ' + note).join('\n') + '\n' : '';
  // The key in branch names and commit messages is how a PR finds its ticket (docs/29-tickets.md §6).
  const keyRule = ticketKey ? `\n- 这件事的工单号是 ${ticketKey}。${scope.dshOwnsWorktree
    ? 'DSH 会在首条消息执行前进入自己的工作树。保持当前工作树和分支，在那里完成工作。'
    : `新开的分支名以「${ticketKey}-」开头。`}提交说明以 ${ticketKey} 开头。` : '';
  // With a ticket, the agent pushes its branch and opens the PR. Whether a PR is merged is the 老板's decision: the
  // agent merges only when his words say so, and the merge closes the ticket. A lab prototype and work without a key stay local.
  const opensPr = Boolean(ticketKey) && !scope.parentExplorationId;
  const pushRule = opensPr
    ? `- 改完提交后推送分支并开 PR，PR 标题以 ${ticketKey} 开头；已经有这张单的 PR 就推到原分支上更新它，需要拆成几个 PR 自己定。
- 合不合并由老板决定：老板的话里明确说可以合并（合哪个 PR）才合并，只合他说的；没说就不要合并。不要发布。`
    : '- 不要推送，不要发布，不要开 PR。';
  const prReport = opensPr ? '、开了哪些 PR（链接）' : '';
  const checkoutRule = scope.agentCheckout === 'main'
    ? '\n- 按老板要求在项目主目录工作。'
    : scope.agentCheckout === 'required' && !scope.dshOwnsWorktree
      ? '\n- 按老板要求先自行创建并进入独立 Git worktree，然后才可修改文件。'
      : scope.agentCheckout === 'optional'
        ? '\n- 是否创建 worktree 由你根据并行开发、现有改动和项目约定决定。自行管理你创建的 worktree，尊重目录里的现有改动。'
        : '';
  const checkoutReceipt=scope.agentCheckout
    ? '\n- 在结尾单独写一行「执行目录：<实际执行目录的绝对路径>」，用于核对交付和下一轮续办。' : '';
  if (revision) return `你是研发部。${revisionOpening[revision.from ?? ''] ?? '老板看了你上一轮交回的结果，要接着改。'}

原来的目标：${scope.goal}

老板的话：${revision.note}
${later}
- 在原来的工作区和分支上接着改，不要从头再来。${keyRule}${checkoutReceipt}
${pushRule}
- 最后说清楚：这次改了什么、改了哪些地方、改动在哪个分支或提交上${prReport}、怎么看效果，以及没做完或拿不准的地方。
${statusRule}
${revision.previous ? '\n## 你上一轮交回的说明\n' + revision.previous + '\n' : ''}${context ? '\n' + contextNotes(scope, context) : ''}`;
  return `你是研发部，老板交代了下面这件事，请在当前项目里完成它。

目标：${scope.goal}
${later}
- 怎么改、要不要开分支、何时提交，按这个项目平时的做法自己决定。${keyRule}${checkoutRule}${checkoutReceipt}
${pushRule}
- 最后说清楚：做了什么、改了哪些地方、改动在哪个分支或提交上${prReport}、怎么跑起来看效果，以及没做完或拿不准的地方。
${statusRule}
${context ? '\n' + contextNotes(scope, context) : ''}`;
}

/** Multica's issue statuses: the mapping lives in issue-status.ts, shared with 内容创作部 and 实验室. */
export { engineeringIssueStatus as issueStatus, issueStatusLabels, type IssueStatus } from '../../core/issue-status.js';

// The agent decides, as in Multica, whether it delivered (in_review) or cannot go on without something (blocked).
const statusRule = `- 说明的最后单独一行写状态，二选一：做完了要做的写「状态：in_review」；缺东西做不下去写「状态：blocked」，并在说明里写清缺的是什么。`;
const statusLine = /^\s*(?:状态|status)\s*[:：]\s*`?([^\s`]{1,40})`?\s*$/i;

/** The last status line wins; a missing or unknown one counts as delivered. The status lines are not kept in the account. */
export function agentStatus(said: string): { status: 'in_review' | 'blocked'; account: string } {
  let status: 'in_review' | 'blocked' = 'in_review';
  const kept: string[] = [];
  for (const line of said.split('\n')) {
    const match = statusLine.exec(line);
    if (!match) { kept.push(line); continue; }
    const value = match[1]!.toLowerCase();
    status = value === 'blocked' ? 'blocked' : 'in_review';
  }
  return { status, account: kept.join('\n').trim() };
}

const attemptStates: Record<string, string> = { done: '做完了', unknown: '结果不明', running: '没有结束记录', interrupted: '被中断' };

/** The project facts an agent reads before working, as short labelled lines. The structured snapshot itself is
 * stored with the attempt for audit; the agent only needs what helps it pick the work back up. */
function contextNotes(scope: Scope, context: EngineeringContext) {
  const line = (label: string, value: string | null | undefined) => value ? `- ${label}：${value}` : '';
  const short = (value: string, size = 160) => value.replace(/\s+/g, ' ').trim().slice(0, size);
  const previous = context.previousAttempt;
  const ownGoal = short(scope.goal, 30);
  const reports = context.reports.filter(report => !report.summary.includes(ownGoal)).slice(0, 4);
  const resumed = context.session.mode === 'resume';
  const sections = [
    '## 项目现状（供参考，不是新的授权）',
    resumed ? '你在原来的会话里接着做，之前的上下文仍然有效；下面只是最新情况。'
      : '先读项目自己的 AGENTS.md 和约定。这是新会话，下面是恢复上下文用的事实。',
    line('项目', context.project.title + (context.project.purpose ? `（${short(context.project.purpose, 80)}）` : '')),
    scope.agentCheckout && resumed ? line('工单已登记的执行目录',context.project.workspace) : '',
    line('Git', [context.git.branch && `分支 ${context.git.branch}`, context.git.head && `HEAD ${context.git.head.slice(0, 7)}`,
      context.git.status ? `未提交改动 ${context.git.status.split('\n').filter(Boolean).length} 处` : '工作区干净'].filter(Boolean).join('，')),
    context.git.recent ? '- 最近提交：' + context.git.recent.split('\n').filter(Boolean).join('；') : '',
    previous ? line('上一轮', `第 ${previous.attempt} 次（${previous.agent}）${attemptStates[previous.state] ?? previous.state}`) : '',
    ...context.goals.map(goal => line('目标', short(String(goal.title), 120))),
    ...context.commitments.map(item => line('承诺', short(String(item.deliverable), 120))),
    ...reports.map(report => line('最近汇报', short(report.summary))),
    ...context.memories.map(memory => line('项目记忆', short(String(memory.text)))),
    context.employee ? line('你的岗位', context.employee.name + (context.employee.instructions ? `：${short(context.employee.instructions, 200)}` : '')) : '',
    ...(context.employee?.memories ?? []).slice(0, 6).map(memory => line('个人经验', short(String((memory as { text?: unknown }).text ?? ''), 160))),
  ];
  return sections.filter(Boolean).join('\n');
}

/** Where the change is, from the recorded artifact summary: the changed files against the base commit. */
function changedFiles(artifact: string | null) {
  if (!artifact) return [];
  let saved: { changes?: unknown; files?: unknown; changedPaths?: unknown };
  try { saved = JSON.parse(artifact); } catch { return []; }
  if (Array.isArray(saved.changedPaths) && saved.changedPaths.every(path => typeof path === 'string')) return saved.changedPaths as string[];
  const stat = typeof saved.changes === 'string' ? saved.changes.split('\n').filter(line => line.includes('|')) : [];
  const status = typeof saved.files === 'string' ? saved.files.split('\n').filter(Boolean) : [];
  return [...new Set([...stat.map(line => line.split('|')[0]!.trim()), ...status.map(line => line.slice(3).trim())].filter(Boolean))];
}

export const runDeliveryAgent: AgentRun = async (agent, workspace, prompt, signal, record, turn) => {
  return runAgentSession({agent,mode:'engineering',cwd:workspace,prompt,signal,record,timeoutMs:agentTimeoutMs,
    turn:{...turn,onStarted:pid=>{turn?.started?.(pid);turn?.onStarted?.(pid);},onNative:receipt=>{
      if (receipt.nativeSessionId) turn?.recordSession?.(receipt.nativeSessionId);
      turn?.onNative?.(receipt);
    }}});
};

export class EngineeringDelivery {
  readonly team: EmployeeTeam;
  readonly tickets: TicketIndex;
  readonly timeline: TicketTimeline;
  private active = new Map<string, Job>();
  /** First time each new DSH ticket found DSH Desktop not running; in memory, so a restart starts the wait over. */
  private dshDesktopMissing = new Map<string, number>();
  private controllers = new Map<string, AbortController>();

  constructor(private db: DatabaseSync, private governance: Governance, private owner: string,
    private agent: (kind?: AgentKind) => Agent | undefined, private checkQuota?: CheckQuota,
    private run: AgentRun = runDeliveryAgent, private now: () => number = Date.now,
    private config: EngineeringConfig = {}) {
    this.team = new EmployeeTeam(db, owner, this.now);
    this.team.initializeDefaults();
    this.tickets = new TicketIndex(db, owner, this.now);
    this.timeline = new TicketTimeline(db, owner, this.now);
    this.governance.departmentTransaction(() => { this.backfillTickets(); this.timeline.backfill(); });
    db.prepare("UPDATE engineering_delivery SET state='interrupted' WHERE owner_id=? AND state='running'").run(owner);
    db.prepare("UPDATE engineering_delivery_attempts SET state='interrupted' WHERE owner_id=? AND state='running'").run(owner);
    // Older builds could mark the ticket Cancelled without a terminal attempt. Restore the truthful
    // unknown/quiescing state and keep resources until the exact exit can independently be proved.
    db.prepare(`UPDATE engineering_delivery SET state='draining',exit_confirmed=0,finished_at=NULL
      WHERE owner_id=? AND state='cancelled' AND cancel_requested_at IS NOT NULL AND EXISTS (
        SELECT 1 FROM engineering_delivery_attempts a WHERE a.owner_id=engineering_delivery.owner_id
        AND a.report_id=engineering_delivery.report_id AND a.attempt=engineering_delivery.attempt_count
        AND a.state IN ('running','interrupted','unknown') AND a.finished_at IS NULL)`).run(owner);
  }

  // The secretary hands over work it understood from the Owner's words. It starts at once, in the session the secretary
  // explicitly picked or in an isolated ticket workspace. The result comes back as a department report.
  // The optional receipt is synchronous and runs before this admission commits.
  // The caller can link its pre-existing intent without nesting an async transaction.
  async dispatch(raw: unknown, recordAcceptance?:()=>void) {
    const input = dispatchInput.parse(raw);
    const requestDigest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const duplicate = () => {
      if (!input.operationId) return;
      const row = this.db.prepare('SELECT report_id,state,employee_id,team_id,request_digest FROM engineering_delivery WHERE owner_id=? AND operation_id=?')
        .get(this.owner,input.operationId);
      if (!row) return;
      return row.request_digest === requestDigest
        ? { status:'duplicate' as const, reportId:String(row.report_id), state:String(row.state), duplicate:true,
          leadEmployeeId:String(row.employee_id), teamId:row.team_id as string|null }
        : { status:'denied' as const, reason:'operation_payload_conflict' };
    };
    const replay = duplicate();
    if (replay) return replay;
    if (!this.prototypeParent(input,input.operationId)) return {status:'denied' as const,reason:'parent_exploration_not_current'};
    const project = this.db.prepare("SELECT workspace,version FROM projects WHERE owner_id=? AND id=? AND state='active'").get(this.owner,input.projectId);
    if (!project) return { status:'denied' as const, reason:'project_not_active' };
    if (input.expectedProjectVersion!==undefined && Number(project.version)!==input.expectedProjectVersion)
      return {status:'denied' as const,reason:'project_version_conflict'};
    const assignee = this.team.resolveRecipient({ employeeId:input.employeeId, teamId:input.teamId, role:'engineer' });
    if (assignee.status !== 'resolved') return assignee;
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
        AND d.stopped_at IS NULL AND coalesce(d.department,'engineering') IN ('engineering','business')`).get(this.owner,input.projectId);
      if (!current) return { status:'denied' as const, reason:'project_not_active' };
      if (input.expectedProjectVersion!==undefined && Number(current.version)!==input.expectedProjectVersion)
        return {status:'denied' as const,reason:'project_version_conflict'};
      const currentEngineer = this.team.resolveRecipient({employeeId:assignee.employeeId,teamId:assignee.teamId,role:'engineer'});
      if (currentEngineer.status !== 'resolved') return currentEngineer;
      if (editorial && !this.editorialProject(editorial.projectId)) return {status:'denied' as const,reason:'editorial_project_not_active'};
      if (!input.operationId) {
        const existing = this.db.prepare(`SELECT report_id,employee_id,team_id FROM engineering_delivery WHERE owner_id=? AND project_id=?
          AND json_extract(goal,'$.goal')=? AND employee_id=? AND requested_session IS NOT NULL
          AND state IN ('queued','running','interrupted','awaiting_worker','awaiting_resource') ORDER BY rowid DESC LIMIT 1`)
          .get(this.owner,input.projectId,input.goal,assignee.employeeId);
        if (existing) return { status:'duplicate' as const,reportId:String(existing.report_id),duplicate:true,
          leadEmployeeId:String(existing.employee_id),teamId:existing.team_id as string|null };
      }
      const reportId = 'work-' + randomUUID();
      const agentCheckout=input.workspace==='main'?'main':input.workspace==='worktree' || place.isolate?'required':'optional';
      if (agentCheckout==='required' && !place.base) return {status:'denied' as const,reason:'worktree_requires_git'};
      const scope:Scope = { projectId:input.projectId,goal:input.goal,employeeId:assignee.employeeId,teamId:assignee.teamId,
        editorial,correlationId:input.correlationId,parentRequestId:input.parentRequestId,
        parentExplorationId:input.parentExplorationId,
        agentCheckout, ...(place.base ? { baseCommit:place.base } : {}),...(place.checkout ? { checkout:place.checkout } : {}) };
      const requested = input.session.mode==='resume' && (input.workspace==='worktree' || place.forbidResume)
        ? { mode:'new' as const,tool:input.session.tool } : input.session;
      const tool = (kind?:string) => kind ? agentNames[kind] ?? kind : '默认 Agent';
      const where = place.checkout
        ? place.why + '，续接 ' + tool(requested.tool) + ' 会话 ' + (requested.mode === 'resume' ? requested.sessionId : '')
        : place.why + '，' + (requested.mode === 'resume'
          ? '续接 ' + tool(requested.tool) + ' 会话 ' + requested.sessionId : '新开 ' + tool(requested.tool) + ' 会话');
      const recorded = this.governance.reportFromDepartment(this.owner,{ reportId,projectId:input.projectId,department:'engineering',kind:'accepted',
        factKey:reportId,causationId:input.correlationId ?? reportId,evidenceRefs:[reportId],createdAt:this.now(),urgency:'digest',
        summary:(input.backlog ? '记下「' + input.goal + '」，先放着，不开工。' : assignee.employee.name + '接单「' + input.goal + '」。' + where + '。').slice(0,1000) });
      if (recorded.status === 'denied') return recorded;
      this.db.prepare(`INSERT INTO engineering_delivery
        (owner_id,report_id,project_id,project_version,goal,state,requested_session,requested_runtime,employee_id,employee_snapshot,
        editor_snapshot,team_id,operation_id,request_digest,correlation_id,parent_request_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(this.owner,reportId,input.projectId,current.version,JSON.stringify(scope),input.backlog ? 'backlog' : 'queued',
          JSON.stringify(requested),requested.tool ?? null,assignee.employeeId,JSON.stringify(this.employeeSnapshot(assignee.employeeId,input.projectId)),
          JSON.stringify(this.editorSnapshot(scope)),assignee.teamId ?? null,input.operationId ?? null,requestDigest,input.correlationId ?? reportId,input.parentRequestId ?? null);
      const ticketKey = this.openTicket(reportId, input.projectId, input.goal);
      this.timeline.record({ ticketKey, kind:'status', from:null, to:input.backlog ? 'backlog' : 'todo', actor:'secretary',
        reason:'开单：' + input.goal, reportId, dedupeKey:'open:' + reportId });
      recordAcceptance?.();
      return { status:'queued' as const,state:input.backlog ? 'backlog' as const : 'queued' as const,reportId,ticketKey,where,branch:null,leadEmployeeId:assignee.employeeId,
        teamId:assignee.teamId ?? null };
    });
  }

  private editorialProject(projectId:string) {
    return Boolean(this.db.prepare(`SELECT 1 FROM projects p JOIN project_department d ON d.owner_id=p.owner_id AND d.project_id=p.id
      WHERE p.owner_id=? AND p.id=? AND p.state='active' AND d.department='operations' AND d.stopped_at IS NULL`).get(this.owner,projectId));
  }

  /** A prototype is a child of one reserved exploration attempt, even while its receipt is being recovered. */
  private prototypeParent(scope:Pick<Scope,'parentExplorationId'|'projectId'|'goal'|'employeeId'|'editorial'>,operationId?:string|null) {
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
    const prototype=(JSON.parse(String(run.spec)) as {prototype?:{projectId:string;goal:string;employeeId?:string;maxUnits:number}}).prototype;
    return Boolean(prototype && scope.projectId === prototype.projectId && scope.goal === prototype.goal
      && (!prototype.employeeId || scope.employeeId === prototype.employeeId) && !scope.editorial
      && Number(run.amount)>=prototype.maxUnits);
  }

  private async placement(input: z.infer<typeof dispatchInput>, root: string):
    Promise<{ base?: string; checkout?: string; forbidResume?: true; isolate?: true; why: string }> {
    if (input.workspace === 'main') return { why: '按要求用主目录' };
    const top = await worktreeBase(root);
    if (input.workspace === 'auto' && input.session.mode === 'resume') {
      const { tool, sessionId } = input.session;
      const sessions = (await this.config.discover?.() ?? []).find(item => resolve(item.workspace) === resolve(root))?.sessions ?? [];
      const picked = sessions.find(item => item.tool === tool && item.sessionId === sessionId);
      if (picked) {
        const checkout = top ? await linkedCheckout(root, picked.path) : undefined;
        const managed = sessionDirectory(picked.path, join(root, ticketWorktreeDirectory));
        const alreadyAssigned=checkout && this.db.prepare('SELECT 1 FROM engineering_delivery WHERE owner_id=? AND worktree=?').get(this.owner,checkout);
        if (checkout && !managed && !alreadyAssigned) return { checkout, why: '这件事接着会话 ' + sessionId + ' 做，它在独立工作区 ' + checkout + ' 里，就在那里接着做' };
        if (managed || alreadyAssigned) return {forbidResume:true,why:'Agent 判断是否开工作树，原会话目录属于其他工单'};
        if (!checkout && sessionDirectory(picked.path, root)) return { why: '这件事接着会话 ' + sessionId + ' 做，它就在主目录里' };
      }
    }
    // Without Git there is nothing to branch from: the work runs in the project directory, one ticket at a time.
    if (!top) return { why: '项目目录不是 Git 仓库根目录，在主目录排队做' };
    const start = await defaultBranch(root);
    // Same-project parallel work is on: a new session gets its own worktree, so it never shares the project checkout.
    if (input.workspace === 'auto' && input.session.mode === 'new' && engineeringSettings(this.db, this.owner).parallelWorktrees)
      return { base:start?.commit ?? top, isolate:true, why:'同项目并行，由 Agent 在独立工作树里执行' };
    return { base:start?.commit ?? top, why:input.workspace==='worktree' ? '由 Agent 在独立工作树里执行' : '由 Agent 判断是否需要工作树' };
  }

  async setup(raw: unknown) {
    const scope = engineeringScope.parse(raw);
    delete scope.baseCommit;
    delete scope.ticketWorkspace;
    scope.agentCheckout='optional';
    if (scope.employeeId) {
      const project = this.db.prepare("SELECT workspace FROM projects WHERE owner_id=? AND id=? AND state='active'").get(this.owner,scope.projectId);
      if (!project) return false;
      scope.baseCommit = await worktreeBase(String(project.workspace));
      // Same-project parallel work covers approved project work too: it gets its own worktree like a secretary ticket.
      if (scope.baseCommit && engineeringSettings(this.db, this.owner).parallelWorktrees) scope.agentCheckout='required';
    }
    return this.governance.departmentTransaction(() => {
      if (!this.db.prepare("SELECT 1 FROM projects WHERE owner_id=? AND id=? AND state='active'").get(this.owner, scope.projectId)) return false;
      const engineer = this.team.resolveRecipient({ employeeId:scope.employeeId,teamId:scope.teamId,role:'engineer' });
      if (engineer.status !== 'resolved') return false;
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
    const key = requestKey(scope);
    const active = (this.db.prepare(`SELECT j.state,j.goal FROM engineering_delivery j JOIN department_reports r
      ON r.owner_id=j.owner_id AND r.report_id=j.report_id WHERE j.owner_id=? AND j.project_id=?
      AND (j.state IN ('queued','running','interrupted','awaiting_resource') OR (j.state='offered' AND r.superseded_at IS NULL
      AND json_extract(r.body,'$.decision.expiresAt')>? AND NOT EXISTS (SELECT 1 FROM project_directives x
        WHERE x.owner_id=j.owner_id AND x.source_report_id=j.report_id AND json_extract(x.payload,'$.optionId')!='continue')))
      ORDER BY j.rowid DESC`)
      .all(this.owner, scope.projectId, this.now()) as {state:string;goal:string}[])
      .find(row => { const stored = engineeringScope.safeParse(JSON.parse(row.goal)); return stored.success && requestKey(stored.data) === key; });
    if (active && (scope.baseCommit || active.state === 'offered' || JSON.stringify(this.spec(scope.projectId)) === goal)) return true;
    // Preparing a proposal does not replace the approved scope. Its immutable proposed scope lives in
    // engineering_delivery until the matching Owner choice is applied by authorize().
    const reportId = 'scope-' + randomUUID();
    const assignee = scope.employeeId && this.team.employee(scope.employeeId)?.name;
    const editorial = scope.editorial?.employeeId ? '做完后交给' + this.team.employee(scope.editorial.employeeId)?.name
      + '为运营项目 ' + scope.editorial.projectId + ' 写初稿并独立审稿。' : '';
    const recorded = this.governance.reportFromDepartment(this.owner, { reportId, projectId: scope.projectId, department: 'engineering',
      kind: 'decision', factKey: scope.baseCommit ? reportId : 'engineering-scope', causationId: reportId, evidenceRefs: [reportId], createdAt: this.now(), urgency: 'now',
      summary: (editorial + (assignee ? '交给' + assignee + '研发「' : '开始研发「') + scope.goal + '」？' + plan(scope)).slice(0, 1000),
      decision: { options: [{ id: 'continue', label: '继续推进', cost: cost(scope), consequence: (editorial + plan(scope)).slice(0, 1000) },
        { id: 'defer', label: '暂缓', cost: '无', consequence: '本次不执行。' }], recommendedOptionId: 'continue',
        expiresAt: this.now() + 86_400_000, safeDefault: 'defer' } });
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
    this.db.prepare(`INSERT INTO engineering_delivery
      (owner_id,report_id,project_id,project_version,goal,state,employee_id,employee_snapshot,editor_snapshot,
      team_id,correlation_id,parent_request_id)
      VALUES (?,?,?,0,?,'offered',?,?,?,?,?,?)`).run(this.owner,report,project,JSON.stringify(spec),engineer.employeeId,
        JSON.stringify(this.employeeSnapshot(engineer.employeeId,project)),JSON.stringify(this.editorSnapshot(spec)),
        engineer.teamId ?? null,spec.correlationId ?? report,spec.parentRequestId ?? null);
    const key = this.openTicket(report, project, spec.goal);
    this.timeline.record({ ticketKey:key, kind:'status', from:null, to:'backlog', actor:'secretary',
      reason:'等你批准：' + spec.goal, reportId:report, dedupeKey:'offer:' + report });
  }

  /** Every piece of engineering work is one ticket; its key replaces the record id in sessions and replies. */
  private openTicket(reportId: string, projectId: string, goal: string) {
    const key = this.tickets.open({ projectId, department: 'engineering', title: goal, recordKind: 'engineering', recordId: reportId }).key;
    this.db.prepare('UPDATE engineering_delivery SET ticket_key=? WHERE owner_id=? AND report_id=?').run(key, this.owner, reportId);
    return key;
  }

  // Work recorded before tickets existed gets keys in the order it was created. Its sessions and saved material move
  // from the record's scope to the ticket's in the same transaction, so a running attempt keeps its lock.
  private backfillTickets() {
    const rows = this.db.prepare(`SELECT report_id,project_id,goal FROM engineering_delivery WHERE owner_id=? AND ticket_key IS NULL ORDER BY rowid`)
      .all(this.owner) as Array<{ report_id: string; project_id: string; goal: string }>;
    for (const row of rows) {
      const key = this.openTicket(row.report_id, row.project_id, parseScope(row.goal).goal);
      for (const table of ['workspace_sessions', 'workspace_artifacts'])
        this.db.prepare(`UPDATE ${table} SET task_ref=? WHERE owner_id=? AND task_ref=?`).run('ticket:' + key, this.owner, 'engineering:' + row.report_id);
    }
  }

  /** The session scope of a piece of work: its ticket, so every attempt and revision shares one session. */
  private taskRef(job: Pick<Job, 'report_id' | 'ticket_key'>) {
    return job.ticket_key ? 'ticket:' + job.ticket_key : 'engineering:' + job.report_id;
  }

  /** Ticket keys and record ids both name a piece of work. */
  private recordId(reportId: string) {
    return this.tickets.recordId('engineering', reportId);
  }

  private compatibleVersion(job: Job, version: number, current: number) {
    if (version === current) return true;
    if (current < version) return false;
    const allowed=new Set(this.config.workspaces?.migrationVersions(job.project_id,version,current) ?? []);
    if (parseScope(job.goal).baseCommit) {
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

  authorize(report: string, version: number) {
    return this.governance.departmentTransaction(() => {
      const job = this.db.prepare("SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=? AND state='offered'")
        .get(this.owner, report) as Job | undefined;
      if (!job) return false;
      const scope = parseScope(job.goal);
      const current = this.db.prepare(`SELECT p.version FROM projects p LEFT JOIN project_department d
        ON d.owner_id=p.owner_id AND d.project_id=p.id WHERE p.owner_id=? AND p.id=? AND p.state='active'
        AND d.stopped_at IS NULL AND coalesce(d.department,'engineering') IN ('engineering','business')`).get(this.owner, job.project_id);
      if (!current || !this.compatibleVersion(job,version,Number(current.version))) {
        this.finish(job, 'blocked', '研发批准尚未开始执行，但项目版本或部门已变化；请重新确认。', 'system');
        return false;
      }
      if (!scope.baseCommit) this.db.prepare('INSERT INTO engineering_scopes VALUES (?,?,?) ON CONFLICT(owner_id,project_id) DO UPDATE SET spec=excluded.spec')
        .run(this.owner, job.project_id, JSON.stringify(scope));
      const employee = job.employee_snapshot ?? JSON.stringify(this.employeeSnapshot(job.employee_id,job.project_id));
      const editor = job.editor_snapshot ?? JSON.stringify(this.editorSnapshot(scope));
      this.db.prepare(`UPDATE engineering_delivery SET state='queued',project_version=?,employee_snapshot=?,editor_snapshot=?
        WHERE owner_id=? AND report_id=? AND state='offered'`).run(version,employee,editor,this.owner,report);
      if (job.ticket_key) this.timeline.record({ ticketKey: job.ticket_key, from: job.state, to: 'queued', actor: 'owner',
        reason: '批准开工', reportId: job.report_id, attempt: job.attempt, dedupeKey: 'authorize:' + job.report_id });
      return true;
    });
  }

  pending(project: string) {
    return !!this.db.prepare(`SELECT 1 FROM engineering_delivery WHERE owner_id=? AND project_id=?
      AND state IN ('queued','running','interrupted','awaiting_resource','awaiting_worker','unknown_start')`).get(this.owner, project);
  }

  cost(project: string) { const scope = this.spec(project); return scope ? cost(scope) : '无'; }

  // Starting an agent call needs the project version and authorization window the Owner approved. Once a call has
  // started, and while checking what an interrupted call left, only pausing or stopping the project, moving it to
  // another department or replacing the goal ends the work: unrelated project edits and expiry do not discard it.
  private eligible(job: Job, phase: 'dispatch' | 'execution' = 'dispatch') {
    if (this.db.prepare('SELECT cancel_requested_at FROM engineering_delivery WHERE owner_id=? AND report_id=?').get(this.owner,job.report_id)?.cancel_requested_at != null) throw new Error('本委托已取消，停止后续执行');
    const project = this.db.prepare(`SELECT p.workspace,p.version FROM projects p LEFT JOIN project_department d
      ON d.owner_id=p.owner_id AND d.project_id=p.id WHERE p.owner_id=? AND p.id=? AND p.state='active'
      AND d.stopped_at IS NULL AND coalesce(d.department,'engineering') IN ('engineering','business')`).get(this.owner, job.project_id);
    const scope = parseScope(job.goal);
    if (!project || (!scope.baseCommit && !job.requested_session && JSON.stringify(this.spec(job.project_id)) !== JSON.stringify(scope))
      || (phase === 'dispatch' && !this.compatibleVersion(job,job.project_version,Number(project.version)))) throw new Error('项目版本、研发目标或部门已变化');
    if (!this.prototypeParent(scope,job.operation_id)) throw new Error('父探索已暂停、结束、版本变化或预算不再保留，停止原型执行');
    return String(project.workspace);
  }

  // A lab prototype reports straight back to the laboratory: its success is done, and anything else is a failure the
  // laboratory can see (blocked), never "waiting for the 老板".
  private finish(job: Job, state: 'in_review' | 'done' | 'blocked' | 'unknown_start', detail: string,
    actor: TicketActor = 'employee') {
    const employee = job.employee_id && this.team.employee(job.employee_id);
    const summary = employee ? employee.name + ' · ' + detail : detail;
    this.governance.departmentTransaction(() => {
      if (!this.db.prepare(`SELECT 1 FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=?
        AND state IN ('offered','queued','running','interrupted','awaiting_worker','awaiting_resource')`).get(this.owner, job.report_id, job.attempt)) return;
      const before = this.db.prepare('SELECT state FROM engineering_delivery WHERE owner_id=? AND report_id=?')
        .get(this.owner, job.report_id) as { state: string } | undefined;
      this.governance.reportFromDepartment(this.owner, { reportId: receiptId(state === 'unknown_start' ? 'unknown-start' : 'delivery', job), projectId: job.project_id,
        department: 'engineering', kind: state === 'in_review' ? 'review' : state === 'done' ? 'result' : 'blocked', factKey: 'delivery-' + job.report_id,
        causationId: job.report_id, urgency: 'digest', evidenceRefs: [job.report_id], summary: headline(summary), createdAt: this.now() });
      this.db.prepare('UPDATE engineering_delivery SET retry_at=NULL,wait_reason=NULL,state=?,finished_at=?,detail=? WHERE owner_id=? AND report_id=?')
        .run(state, this.now(), summary, this.owner, job.report_id);
      if (!job.attempt_count && state !== 'unknown_start') this.db.prepare('UPDATE engineering_delivery SET exit_confirmed=1 WHERE owner_id=? AND report_id=?').run(this.owner,job.report_id);
      if (job.ticket_key) this.timeline.record({ ticketKey: job.ticket_key, from: before?.state ?? job.state, to: state, actor,
        reason: summary, reportId: job.report_id, attempt: job.attempt });
    });
  }

  confirmStopped(raw: unknown) {
    const { reportId: given,attempt } = z.strictObject({ reportId:id,attempt:z.number().int().positive() }).parse(raw);
    const reportId = this.recordId(given);
    if (this.controllers.has(reportId)) return false;
    const draining = this.db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=?
      AND state='draining' AND cancel_requested_at IS NOT NULL`).get(this.owner,reportId,attempt) as Job | undefined;
    if (draining) return this.confirmLocalCancellation(draining,'老板核对了这一轮执行已停止', 'owner');
    const confirmed=this.governance.departmentTransaction(() => {
      // Done may keep an execution whose worker was not registered (for example after a daemon restart).
      // Confirming it settles the execution only; the ticket stays Done.
      if (this.db.prepare(`UPDATE engineering_delivery SET exit_confirmed=1,retry_at=NULL,wait_reason=NULL
        WHERE owner_id=? AND report_id=? AND attempt=? AND state='done' AND exit_confirmed=0`)
        .run(this.owner,reportId,attempt).changes) {
        this.db.prepare(`UPDATE engineering_delivery_attempts SET state='unknown',finished_at=coalesce(finished_at,?)
          WHERE owner_id=? AND report_id=? AND attempt=? AND state IN ('running','interrupted')`).run(this.now(),this.owner,reportId,attempt);
        return true;
      }
      return Boolean(this.db.prepare(`UPDATE engineering_delivery SET exit_confirmed=1,
        state=CASE WHEN cancel_requested_at IS NULL THEN 'interrupted' ELSE 'cancelled' END
        WHERE owner_id=? AND report_id=? AND attempt=? AND state IN ('unknown_start','draining')`).run(this.owner,reportId,attempt).changes);
    });
    if (confirmed) {
      const job=this.db.prepare('SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=?')
        .get(this.owner,reportId,attempt) as Job|undefined;
      if (job?.ticket_key && job.state === 'cancelled') this.timeline.record({ ticketKey: job.ticket_key, from: 'draining',
        to: 'cancelled', actor: 'owner', reason: '取消完成', reportId: job.report_id, attempt: job.attempt });
      if (job) this.reconcileStoppedSessions(job,true);
      try { this.continueWithPendingNotes(reportId); } catch { /* the words stay pending */ }
    }
    return confirmed;
  }

  private stopAfterCommit(job:Job,state:'done'|'draining'|'cancelled',reason:string) {
    const controller=this.controllers.get(job.report_id);
    if (!controller) return;
    this.governance.afterDepartmentCommit(
      () => controller.abort(new Error(reason)),
      () => this.controllers.get(job.report_id)===controller && Boolean(this.db.prepare(
        'SELECT 1 FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=? AND attempt_count=? AND state=?'
      ).get(this.owner,job.report_id,job.attempt,job.attempt_count,state)),
    );
  }

  // The Owner looked at the work and says it is fine. Only his own words reach this (the secretary's close-work).
  // He may have finished it outside Perpetua, so any open state may be closed, including Backlog, Todo and a run
  // still in progress. A run still in flight is stopped; its finish() sees the ticket is already Done and leaves it.
  close(raw: unknown) {
    const { reportId: given, note } = z.strictObject({ reportId: id, note: z.string().trim().max(4000).optional() }).parse(raw);
    const reportId = this.recordId(given);
    const closed = this.governance.departmentTransaction(() => {
      const job = this.db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=?
        AND state NOT IN ('done','cancelled') AND cancel_requested_at IS NULL`).get(this.owner, reportId) as Job | undefined;
      if (!job) return false;
      const receipt = this.governance.reportFromDepartment(this.owner, { reportId: receiptId('closed', job), projectId: job.project_id,
        department: 'engineering', kind: 'result', factKey: 'delivery-' + job.report_id, causationId: job.report_id, urgency: 'digest',
        evidenceRefs: [job.report_id], summary: headline(`「${parseScope(job.goal).goal}」老板看过，完成。`), createdAt: this.now() });
      if (receipt.status === 'denied') throw new Error(receipt.reason);
      revokeExecution(this.db,this.owner,`engineering:${job.report_id}:${job.attempt_count}`,this.now());
      // The account he looked at stays as the detail; the closing itself is not relayed back to him.
      // He says it is fine, so words still waiting for a next attempt are settled too.
      this.db.prepare(`UPDATE engineering_delivery SET state='done',finished_at=?,retry_at=NULL,wait_reason=NULL,pending_notes=NULL,
        closed_by=NULL,relayed_at=coalesce(relayed_at,?) WHERE owner_id=? AND report_id=?`).run(this.now(), this.now(), this.owner, reportId);
      if (job.ticket_key) this.timeline.record({ ticketKey: job.ticket_key, from: job.state, to: 'done', actor: 'owner',
        reason: note ? `老板说「${note}」，收尾。` : '老板看过，完成。', reportId: job.report_id, attempt: job.attempt });
      return job;
    });
    // An enclosing secretary transaction may still roll the ticket and command receipt back.
    if (closed) this.stopAfterCommit(closed,'done','老板已把工单标为完成');
    return Boolean(closed);
  }

  /** What he may want to know before saying done: today's state, linked PRs and words still waiting. None of it
   * blocks the closing; the secretary shows these as information, never as a reason to refuse. */
  closeHints(raw: unknown) {
    const { reportId: given } = z.strictObject({ reportId: id }).parse(raw);
    const reportId = this.recordId(given);
    const job = this.db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=?
      AND state NOT IN ('done','cancelled') AND cancel_requested_at IS NULL`).get(this.owner, reportId) as Job | undefined;
    if (!job) return [];
    const view = engineeringIssueStatus(job.state, job.wait_reason);
    const hints = ['当前状态：' + view.statusLabel + (view.statusNote ? '（' + view.statusNote + '）' : '')];
    if (job.ticket_key) {
      const pulls = this.pullRequests(job.ticket_key).filter(pull => pull.current);
      const merged = pulls.filter(pull => pull.state === 'merged').map(pull => '#' + pull.number);
      const open = pulls.filter(pull => pull.state === 'open').map(pull => '#' + pull.number);
      const closed = pulls.filter(pull => pull.state === 'closed').map(pull => '#' + pull.number);
      if (merged.length) hints.push('关联 PR ' + merged.join('、') + ' 已合并');
      if (open.length) hints.push('关联 PR ' + open.join('、') + ' 还没合并');
      if (closed.length) hints.push('关联 PR ' + closed.join('、') + ' 关了没合并');
      if (!pulls.length) hints.push('还没关联 PR');
      const pending = this.pendingNotes(job);
      if (pending.length) hints.push(`还有 ${pending.length} 条追加要求没处理：${pending.at(-1)}`);
      if (this.tickets.get(job.ticket_key)?.keepOpen) hints.push('你说过先别收尾；这次的 Done 会收掉它');
    }
    if (this.controllers.has(reportId)) hints.push(this.dshExecutionPending(job)
      ? 'DSH 桌面回合可能还在跑；Done 只取消等待，需用 confirm-stopped ' + (job.ticket_key ?? job.report_id)
        + ' --attempt ' + job.attempt + ' 核对退出'
      : '这一轮还在跑，标 Done 会停掉它');
    else if (['interrupted','awaiting_worker','unknown_start'].includes(job.state) && job.attempt_count > 0 && !job.exit_confirmed)
      hints.push('重启后没登记的执行可能还在跑；Done 后用 confirm-stopped ' + (job.ticket_key ?? job.report_id)
        + ' --attempt ' + job.attempt + ' 核对退出，确认前不清理工作区');
    return hints;
  }

  /** A DSH Desktop turn whose native session is registered but whose backend stop is not confirmed. */
  private dshExecutionPending(job: Job) {
    const session = this.config.workspaces?.sessionForOperation(`engineering:${job.report_id}:${job.attempt_count}`);
    return session?.backend === 'dsh' && Boolean(session.nativeSessionId);
  }

  /** Whether a recorded worker PID still exists; null when no PID was recorded. EPERM counts as alive. */
  private workerAlive(pid: number | null) {
    if (!pid) return null;
    try { process.kill(pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' ? false : true; }
  }

  /** Done tickets whose execution was not registered in this process keep exit_confirmed=0. Once the recorded
   * worker is demonstrably gone, settle the attempt and release its sessions; without a PID, confirmStopped stays
   * the explicit way to reconcile it. */
  private reconcileClosedExecutions() {
    const rows = this.db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=? AND state='done'
      AND attempt_count>0 AND exit_confirmed=0 AND cancel_requested_at IS NULL`).all(this.owner) as unknown as Job[];
    for (const job of rows) {
      if (this.controllers.has(job.report_id) || this.workerAlive(job.worker_pid) !== false) continue;
      const settled = this.governance.departmentTransaction(() => {
        const changed = this.db.prepare(`UPDATE engineering_delivery SET exit_confirmed=1,retry_at=NULL,wait_reason=NULL
          WHERE owner_id=? AND report_id=? AND state='done' AND attempt_count=? AND exit_confirmed=0`)
          .run(this.owner,job.report_id,job.attempt_count).changes;
        if (!changed) return false;
        this.db.prepare(`UPDATE engineering_delivery_attempts SET state='unknown',finished_at=coalesce(finished_at,?)
          WHERE owner_id=? AND report_id=? AND attempt=? AND state IN ('running','interrupted')`)
          .run(this.now(),this.owner,job.report_id,job.attempt_count);
        return true;
      });
      if (settled) {
        try { this.reconcileStoppedSessions(job,true); } catch { /* retry on the next check */ }
        try { this.continueWithPendingNotes(job.report_id); } catch { /* the words stay pending */ }
      }
    }
  }

  /** An aborted invocation (Done, or Done followed by add) still ends its attempt: mark the attempt finished and,
   * if the ticket is still the same Done attempt, confirm its exit so workspace migration and cleanup can go on.
   * A ticket already requeued by a later add keeps exit_confirmed=0 for its next attempt. */
  private settleAbortedExecution(job: Job, processStopped: boolean) {
    if (!processStopped) return;
    const row = this.db.prepare('SELECT state,attempt_count FROM engineering_delivery WHERE owner_id=? AND report_id=?')
      .get(this.owner,job.report_id) as { state: string; attempt_count: number } | undefined;
    if (!row || !['done','queued'].includes(String(row.state))) return;
    // Aborting the HTTP request of a DSH Desktop turn does not stop the desktop worker. Keep its unknown session
    // and exit_confirmed=0 until confirmStopped (or a later observation) proves the backend has stopped.
    if (this.dshExecutionPending(job)) return;
    this.governance.departmentTransaction(() => {
      this.db.prepare(`UPDATE engineering_delivery_attempts SET state='unknown',finished_at=coalesce(finished_at,?)
        WHERE owner_id=? AND report_id=? AND attempt=? AND state IN ('running','interrupted')`)
        .run(this.now(),this.owner,job.report_id,job.attempt_count);
      if (row.state === 'done' && Number(row.attempt_count) === job.attempt_count)
        this.db.prepare(`UPDATE engineering_delivery SET exit_confirmed=1,retry_at=NULL,wait_reason=NULL
          WHERE owner_id=? AND report_id=? AND attempt=? AND state='done' AND exit_confirmed=0`)
          .run(this.owner,job.report_id,job.attempt_count);
    });
    try { this.reconcileStoppedSessions(job,true); } catch { /* keep the attempt settled; the registry is retried later */ }
  }

  // The Owner wants changes or adds to the work. Finished work (waiting for a look, blocked, or done and reopened) runs
  // again as its next attempt, in the same workspace, branch and agent session, with his words in the prompt. Work that
  // is queued or still running keeps his words: a queued attempt takes them when it starts, and a running one goes on
  // with them as soon as it hands back. There is no limit and nothing happens without his asking.
  revise(raw: unknown) {
    const { reportId: given, note } = z.strictObject({ reportId: id, note: z.string().trim().min(1).max(4000) }).parse(raw);
    const reportId = this.recordId(given);
    return this.governance.departmentTransaction(() => {
      const job = this.db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=?
        AND cancel_requested_at IS NULL AND employee_id IS NOT NULL`).get(this.owner, reportId) as Job | undefined;
      if (!job) return false;
      const scope = parseScope(job.goal);
      const pending = this.pendingNotes(job);
      const finished = job.state === 'in_review' || job.state === 'blocked' || (job.state === 'done' && !scope.parentExplorationId);
      // Done can arrive while the aborted run is still winding down. His next add must reopen now, not wait in
      // pending_notes that only In Review / Blocked would ever consume. next() starts it once the old run is gone.
      // A Done ticket whose old worker is still unconfirmed (for example interrupted across a restart) keeps its
      // execution identity instead: his words wait for confirmStopped, which then reopens it.
      const closingRun = job.state === 'done' && this.controllers.has(reportId) && !this.dshExecutionPending(job);
      const unconfirmedDone = job.state === 'done' && job.attempt_count > 0 && !job.exit_confirmed;
      if (finished && (!this.controllers.has(reportId) || closingRun) && !(unconfirmedDone && !closingRun)) {
        const name = this.team.employee(job.employee_id!)?.name ?? '研发部';
        const result = this.requeue(job, [...pending, note].join('\n\n'),
          `${name}按老板的话${job.state === 'done' ? '重开' : '接着做'}「${scope.goal}」。`);
        if (result) this.setPendingNotes(reportId, []);
        if (result && job.state === 'done' && job.ticket_key) this.tickets.nextGeneration(job.ticket_key);
        return result;
      }
      if (finished || ['offered','queued','running','interrupted','awaiting_worker','awaiting_resource'].includes(job.state)) {
        if (pending.length >= maxPendingNotes) return false;
        if (pending.at(-1) !== note) {
          this.setPendingNotes(reportId, [...pending, note]);
          if (job.ticket_key) this.timeline.record({ ticketKey: job.ticket_key, kind: 'note', from: job.state, to: job.state,
            actor: 'owner', reason: note, reportId, attempt: job.attempt });
        }
        return { status: 'pending' as const, reportId, attempt: job.attempt };
      }
      return false;
    });
  }

  /** What `gh` listed for a project: PRs naming one of its tickets are linked, linked ones are observed, then the
   * project's finished attempts are checked for auto-Done. Settling waits for this observation, so a PR the
   * agent opened just before handing back is seen first. A PR closed unmerged with nothing replacing it is put to the 老板. */
  observePullRequests(projectId: string, pulls: PullRequest[], attemptsAtStart?: ReadonlyMap<string, number>) {
    return this.governance.departmentTransaction(() => {
      const closed: Array<{ key: string; generation: number; pull: PullRequest; transition: string }> = [];
      let linked = 0, changed = 0;
      const known = this.db.prepare('SELECT ticket_key,generation,observed_state,observed_at,excluded_at FROM ticket_pull_requests WHERE owner_id=? AND repo=? AND number=?');
      for (const pull of pulls) {
        const row = known.get(this.owner, pull.repo, pull.number) as { ticket_key: string; generation: number; observed_state: string; observed_at: number; excluded_at: number | null } | undefined;
        if (row) {
          if (row.observed_state === pull.state) continue;
          // The previous observation identifies this transition, even when two polls share a timestamp.
          const observedAt = Math.max(this.now(), row.observed_at + 1);
          this.db.prepare(`UPDATE ticket_pull_requests SET observed_state=?,merged_at=?,title=?,head_branch=?,observed_at=?
            WHERE owner_id=? AND repo=? AND number=?`).run(pull.state, pull.mergedAt, pull.title.slice(0, 300), pull.headBranch.slice(0, 300),
            observedAt, this.owner, pull.repo, pull.number);
          changed++;
          if (row.excluded_at !== null) continue;
          if (pull.state === 'closed') closed.push({ key: row.ticket_key, generation: Number(row.generation), pull, transition: String(row.observed_at) });
          continue;
        }
        const named = linkedKey(pull);
        const ticket = named && this.tickets.get(named.key);
        if (!named || !ticket || ticket.projectId !== projectId || ticket.recordKind !== 'engineering') continue;
        // First seen after a reopen but merged or closed before it: the earlier round's PR, not this one's.
        const endedAt = pull.state === 'merged' ? pull.mergedAt : pull.state === 'closed' ? pull.closedAt ?? null : null;
        const generation = ticket.generationStartedAt !== null && endedAt !== null && endedAt < ticket.generationStartedAt
          ? Math.max(1, ticket.generation - 1) : ticket.generation;
        this.db.prepare(`INSERT INTO ticket_pull_requests(owner_id,repo,number,ticket_key,generation,head_branch,title,url,link_source,
          observed_state,merged_at,observed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(this.owner, pull.repo, pull.number, ticket.key,
          generation, pull.headBranch.slice(0, 300), pull.title.slice(0, 300), pull.url.slice(0, 500), named.source, pull.state,
          pull.mergedAt, this.now());
        linked++;
        // Opened and closed between two looks: put to him just the same.
        if (pull.state === 'closed') closed.push({ key: ticket.key, generation, pull, transition: 'first' });
      }
      for (const { key, generation, pull, transition } of closed) this.reportClosedPullRequest(key, generation, pull, transition);
      const waiting = this.db.prepare(`SELECT j.ticket_key,j.attempt FROM engineering_delivery j ${ticketSettlementAttempt}
        WHERE j.owner_id=? AND j.project_id=? AND j.ticket_key IS NOT NULL AND ${ticketReadyForSettlement}`).all(this.owner, projectId);
      for (const row of waiting) {
        const key = String(row.ticket_key);
        if (!attemptsAtStart || attemptsAtStart.get(key) === Number(row.attempt)) this.settleTicket(key, true);
      }
      return { linked, changed };
    });
  }

  /** He says a PR is not this ticket's delivery: it is taken off, never linked again, and the ticket is checked again.
   * The same number in two repositories of one ticket needs the repository named. */
  unlinkPullRequest(raw: unknown): boolean | 'ambiguous' {
    const { reportId: key, number, repo } = z.strictObject({ reportId: id, number: z.number().int().positive(),
      repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).optional() }).parse(raw);
    return this.governance.departmentTransaction(() => {
      const matches = this.db.prepare(`SELECT repo FROM ticket_pull_requests WHERE owner_id=? AND ticket_key=? AND number=? AND excluded_at IS NULL
        AND (? IS NULL OR repo=?)`).all(this.owner, key, number, repo ?? null, repo ?? null);
      if (matches.length > 1) return 'ambiguous';
      if (!matches.length) return false;
      this.db.prepare(`UPDATE ticket_pull_requests SET excluded_at=? WHERE owner_id=? AND ticket_key=? AND number=? AND repo=?`)
        .run(this.now(), this.owner, key, number, String(matches[0]!.repo));
      this.settleTicket(key);
      return true;
    });
  }

  /** The PRs of a ticket, newest first; excluded ones are left out. */
  pullRequests(key: string) {
    return this.db.prepare(`SELECT p.repo,p.number,p.title,p.url,p.observed_state AS state,p.merged_at AS mergedAt,
      p.generation=t.generation AS current FROM ticket_pull_requests p JOIN tickets t ON t.owner_id=p.owner_id AND t.key=p.ticket_key
      WHERE p.owner_id=? AND p.ticket_key=? AND p.excluded_at IS NULL ORDER BY p.number DESC`).all(this.owner, key)
      .map(row => ({ repo: String(row.repo), number: Number(row.number), title: String(row.title), url: String(row.url),
        state: row.state as PullRequest['state'], mergedAt: row.mergedAt === null ? null : Number(row.mergedAt), current: Boolean(row.current) }));
  }

  // A confirmed exit without a hand-back can use a fresh PR observation as delivery evidence.
  // An earlier merge cannot establish delivery for that later attempt.
  private settleTicket(key: string, observed = false) {
    return this.governance.departmentTransaction(() => {
      const job = this.db.prepare(`SELECT j.*,a.started_at AS started_at FROM engineering_delivery j ${ticketSettlementAttempt}
        WHERE j.owner_id=? AND j.ticket_key=? AND (j.state='in_review' OR (? AND ${ticketReadyForSettlement}))`)
        .get(this.owner, key, Number(observed)) as (Job & { started_at: number | null }) | undefined;
      if (!job || this.controllers.has(job.report_id) || !this.engineeringProject(job.project_id)) return false;
      const mergedSince = job.state === 'blocked' ? job.started_at : null;
      const done = this.db.prepare(`UPDATE engineering_delivery SET state='done',finished_at=?,retry_at=NULL,wait_reason=NULL,relayed_at=NULL,
        closed_by='pull_request' WHERE owner_id=? AND ticket_key=? AND state=? AND attempt=? AND pending_notes IS NULL AND cancel_requested_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM tickets t WHERE t.owner_id=? AND t.key=? AND t.keep_open_generation=t.generation)
        AND EXISTS (SELECT 1 FROM ticket_pull_requests p JOIN tickets t ON t.owner_id=p.owner_id AND t.key=p.ticket_key
          WHERE p.owner_id=? AND p.ticket_key=? AND p.generation=t.generation AND p.excluded_at IS NULL AND p.observed_state='merged'
          AND (? IS NULL OR p.merged_at>=?))
        AND NOT EXISTS (SELECT 1 FROM ticket_pull_requests p JOIN tickets t ON t.owner_id=p.owner_id AND t.key=p.ticket_key
          WHERE p.owner_id=? AND p.ticket_key=? AND p.generation=t.generation AND p.excluded_at IS NULL AND p.observed_state='open')`)
        .run(this.now(), this.owner, key, job.state, job.attempt, this.owner, key, this.owner, key, mergedSince, mergedSince,
          this.owner, key).changes > 0;
      if (!done) return false;
      const mergedPulls = this.pullRequests(key).filter(pull => pull.current && pull.state === 'merged');
      const merged = mergedPulls.map(pull => '#' + pull.number).join('、');
      const receipt = this.governance.reportFromDepartment(this.owner, { reportId: receiptId('merged', job), projectId: job.project_id,
        department: 'engineering', kind: 'result', factKey: 'delivery-' + job.report_id, causationId: job.report_id, urgency: 'digest',
        evidenceRefs: [job.report_id], summary: headline(`「${parseScope(job.goal).goal}」PR ${merged} 已合并，工单 ${key} 自动收尾。`), createdAt: this.now() });
      if (receipt.status === 'denied') throw new Error(receipt.reason);
      if (job.ticket_key) this.timeline.record({ ticketKey: job.ticket_key, from: job.state, to: 'done', actor: 'system',
        reason: 'PR ' + merged + ' 已合并，自动收尾', reportId: job.report_id, attempt: job.attempt,
        prNumber: mergedPulls[0]?.number ?? null, prRepo: mergedPulls[0]?.repo ?? null });
      return true;
    });
  }

  // A PR closed without merging. If another PR of this generation is open or merged, it was replaced and nothing is
  // said; otherwise the secretary asks him whether to drop the work or go on.
  private reportClosedPullRequest(key: string, generation: number, pull: PullRequest, transition: string) {
    if (generation !== this.tickets.get(key)?.generation) return;
    const replaced = this.db.prepare(`SELECT 1 FROM ticket_pull_requests p JOIN tickets t ON t.owner_id=p.owner_id AND t.key=p.ticket_key
      WHERE p.owner_id=? AND p.ticket_key=? AND p.generation=t.generation AND p.excluded_at IS NULL AND p.observed_state IN ('open','merged')
      AND NOT (p.repo=? AND p.number=?)`).get(this.owner, key, pull.repo, pull.number);
    const job = this.db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=? AND ticket_key=? AND state NOT IN ('done','cancelled')`)
      .get(this.owner, key) as Job | undefined;
    if (replaced || !job || !this.engineeringProject(job.project_id)) return;
    const reportId = 'prclosed-' + createHash('sha256').update(JSON.stringify([pull.repo, pull.number, transition])).digest('hex');
    const receipt = this.governance.reportFromDepartment(this.owner, { reportId,
      projectId: job.project_id, department: 'engineering', kind: 'blocked', factKey: reportId,
      causationId: job.report_id, urgency: 'now', evidenceRefs: [job.report_id], createdAt: this.now(),
      summary: headline(`工单 ${key}「${parseScope(job.goal).goal}」的 PR #${pull.number} 关了没合并，也没有替代的 PR。问老板：放弃（cancel ${key}），还是接着改（add ${key} --note "他的原话"）？`) });
    if (receipt.status === 'denied') throw new Error(receipt.reason);
  }

  /** The project still takes engineering work: its own, or a product 运营部 runs. A ticket of a project handed elsewhere is left as it is. */
  private engineeringProject(projectId: string) {
    return Boolean(this.db.prepare(`SELECT 1 FROM projects p LEFT JOIN project_department d ON d.owner_id=p.owner_id AND d.project_id=p.id
      WHERE p.owner_id=? AND p.id=? AND p.state='active' AND d.stopped_at IS NULL AND coalesce(d.department,'engineering') IN ('engineering','business')`)
      .get(this.owner, projectId));
  }

  // He says "先别收尾": the ticket stays open after its current PRs merge, until he closes it himself.
  keepOpen(raw: unknown) {
    const { reportId: given } = z.strictObject({ reportId: id }).parse(raw);
    const reportId = this.recordId(given);
    return this.governance.departmentTransaction(() => {
      const job = this.db.prepare(`SELECT j.ticket_key,j.state,j.attempt,t.generation FROM engineering_delivery j
        JOIN tickets t ON t.owner_id=j.owner_id AND t.key=j.ticket_key WHERE j.owner_id=? AND j.report_id=?
        AND j.state NOT IN ('done','cancelled') AND j.cancel_requested_at IS NULL`).get(this.owner, reportId) as
        (Pick<Job, 'ticket_key'|'state'|'attempt'> & { generation: number }) | undefined;
      if (!job?.ticket_key || !this.tickets.keepOpen(job.ticket_key)) return false;
      // Saying it twice for the same generation is one decision, not two events.
      this.timeline.record({ ticketKey: job.ticket_key, kind: 'keep_open', from: job.state, to: job.state, actor: 'owner',
        reason: '先别收尾', reportId, attempt: job.attempt, dedupeKey: 'keep-open:' + job.ticket_key + ':' + job.generation });
      return true;
    });
  }

  private pendingNotes(job: Pick<Job, 'pending_notes'>): string[] {
    try {
      const notes = JSON.parse(job.pending_notes ?? '[]');
      return Array.isArray(notes) ? notes.map(String) : [];
    } catch { return []; }
  }

  private setPendingNotes(reportId: string, notes: string[]) {
    this.db.prepare('UPDATE engineering_delivery SET pending_notes=? WHERE owner_id=? AND report_id=?')
      .run(notes.length ? JSON.stringify(notes) : null, this.owner, reportId);
  }

  // After an attempt hands back for a look, words he added while it ran send it straight on in the same session.
  // Words the attempt already had in its prompt are settled; a blocked end keeps only the ones it never saw for his next say.
  private continueWithPendingNotes(reportId: string) {
    this.governance.departmentTransaction(() => {
      const job = this.db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=?
        AND (state IN ('in_review','blocked') OR (state='done' AND exit_confirmed=1))
        AND pending_notes IS NOT NULL AND cancel_requested_at IS NULL`).get(this.owner, reportId) as Job | undefined;
      if (!job) return;
      const used = this.db.prepare('SELECT owner_notes,state FROM engineering_delivery_attempts WHERE owner_id=? AND report_id=? AND attempt=?')
        .get(this.owner, reportId, job.attempt_count);
      const remaining = this.pendingNotes(job).slice(this.pendingNotes({ pending_notes: (used?.owner_notes as string | null) ?? null }).length);
      if (job.state === 'done') {
        // Words sent after Done while its old execution was still unconfirmed: reopen only after that exit is
        // confirmed, advancing the delivery generation exactly like an ordinary add after Done.
        if (!remaining.length || parseScope(job.goal).parentExplorationId || this.controllers.has(reportId)) return;
        const name = job.employee_id ? this.team.employee(job.employee_id)?.name ?? '研发部' : '研发部';
        if (this.requeue(job, remaining.join('\n\n'), `${name}按老板的话重开「${parseScope(job.goal).goal}」。`, 'done')) {
          this.setPendingNotes(reportId, []);
          if (job.ticket_key) this.tickets.nextGeneration(job.ticket_key);
        }
        return;
      }
      // Blocked after the agent had his words: they are not sent again with his next say; ones it never saw stay.
      if (job.state === 'blocked') {
        if (used && ['done', 'unknown'].includes(String(used.state))) this.setPendingNotes(reportId, remaining);
        return;
      }
      if (!remaining.length) return this.setPendingNotes(reportId, []);
      const name = job.employee_id ? this.team.employee(job.employee_id)?.name ?? '研发部' : '研发部';
      if (this.requeue(job, remaining.join('\n\n'), `${name}交回这一轮后，按老板追加的话接着做「${parseScope(job.goal).goal}」。`, 'running'))
        this.setPendingNotes(reportId, []);
    });
  }

  // Backlog: parked work that never starts an agent. Work not started yet, waiting for a look or blocked can be parked.
  park(raw: unknown) {
    const { reportId: given } = z.strictObject({ reportId: id }).parse(raw);
    const reportId = this.recordId(given);
    if (this.controllers.has(reportId)) return false;
    return this.governance.departmentTransaction(() => {
      const job = this.db.prepare('SELECT ticket_key,state,attempt FROM engineering_delivery WHERE owner_id=? AND report_id=?')
        .get(this.owner, reportId) as Pick<Job, 'ticket_key'|'state'|'attempt'> | undefined;
      const changed = this.db.prepare(`UPDATE engineering_delivery SET state='backlog',
        retry_at=NULL,wait_reason=NULL,relayed_at=coalesce(relayed_at,?) WHERE owner_id=? AND report_id=? AND cancel_requested_at IS NULL
        AND (state IN ('in_review','blocked') OR (state IN ('queued','awaiting_resource') AND attempt_count<attempt))`)
        .run(this.now(), this.owner, reportId).changes;
      if (!changed) return false;
      if (job?.ticket_key) this.timeline.record({ ticketKey: job.ticket_key, from: job.state, to: 'backlog', actor: 'owner',
        reason: '先放着', reportId, attempt: job.attempt });
      return true;
    });
  }

  // Moving parked work to Todo starts the agent. If this attempt already ran, it continues as the next attempt in the
  // same session, like a revision without new words.
  start(raw: unknown) {
    const { reportId: given } = z.strictObject({ reportId: id }).parse(raw);
    const reportId = this.recordId(given);
    return this.governance.departmentTransaction(() => {
      const job = this.db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=? AND state='backlog'
        AND cancel_requested_at IS NULL`).get(this.owner, reportId) as Job | undefined;
      if (!job) return false;
      if (job.attempt_count < job.attempt) {
        const current = this.currentVersion(job.project_id);
        if (current === undefined) return false;
        // Parked before it ran: it runs under the project version he is looking at now, not the one it was parked under.
        this.db.prepare("UPDATE engineering_delivery SET state='queued',project_version=? WHERE owner_id=? AND report_id=?")
          .run(current, this.owner, reportId);
        if (job.ticket_key) this.timeline.record({ ticketKey: job.ticket_key, from: 'backlog', to: 'todo', actor: 'owner',
          reason: '开始', reportId, attempt: job.attempt });
        return { status: 'queued' as const, reportId, attempt: job.attempt };
      }
      if (!job.employee_id) return false;
      return this.requeue(job, null, `${this.team.employee(job.employee_id)?.name ?? '研发部'}接着做放下的「${parseScope(job.goal).goal}」。`);
    });
  }

  /** The same job as its next attempt. Callers hold the department transaction. */
  private currentVersion(projectId: string) {
    const row = this.db.prepare(`SELECT p.version FROM projects p LEFT JOIN project_department d
      ON d.owner_id=p.owner_id AND d.project_id=p.id WHERE p.owner_id=? AND p.id=? AND p.state='active'
      AND d.stopped_at IS NULL AND coalesce(d.department,'engineering') IN ('engineering','business')`).get(this.owner, projectId);
    return row ? Number(row.version) : undefined;
  }

  private requeue(job: Job, note: string | null, summary: string, from = job.state) {
    const current = this.currentVersion(job.project_id);
    if (current === undefined) return false;
    this.db.prepare(`INSERT INTO engineering_attempt_history
      SELECT owner_id,report_id,attempt,actual_runtime,coalesce(detail,''),?,checkout,finished_at FROM engineering_delivery
      WHERE owner_id=? AND report_id=?`).run(JSON.stringify({ ...(note ? { revisionNote: note } : {}), from }), this.owner, job.report_id);
    // He asked for this himself, so the project version he is looking at now is the one the next attempt runs under.
    this.db.prepare(`UPDATE engineering_delivery SET state='queued',attempt=attempt+1,project_version=?,exit_confirmed=0,
      actual_runtime=NULL,worker_pid=NULL,checkout=NULL,finished_at=NULL,relayed_at=NULL,retry_at=NULL,wait_reason=NULL,detail=NULL,
      closed_by=NULL WHERE owner_id=? AND report_id=?`).run(current, this.owner, job.report_id);
    const receipt = this.governance.reportFromDepartment(this.owner, { reportId: 'revise-' + job.report_id + '-' + (job.attempt + 1),
      projectId: job.project_id, department: 'engineering', kind: 'accepted', factKey: 'delivery-' + job.report_id,
      causationId: job.report_id, evidenceRefs: [job.report_id], createdAt: this.now(), urgency: 'digest', summary: headline(summary) });
    if (receipt.status === 'denied') throw new Error(receipt.reason);
    if (job.ticket_key) this.timeline.record({ ticketKey: job.ticket_key, from, to: 'todo', actor: 'owner',
      reason: summary + (note ? '\n' + note : ''), reportId: job.report_id, attempt: job.attempt + 1 });
    return { status: 'queued' as const, reportId: job.report_id, attempt: job.attempt + 1 };
  }

  /** The session the last attempt ended in and the Owner's note that asked for this attempt. */
  private revision(job: Job) {
    if (job.attempt <= 1) return null;
    const prior = this.db.prepare(`SELECT detail,evidence FROM engineering_attempt_history WHERE owner_id=? AND report_id=? AND attempt=?`)
      .get(this.owner, job.report_id, job.attempt - 1);
    let note = '', from = '';
    try {
      const saved = JSON.parse(String(prior?.evidence ?? '{}')) as { revisionNote?: unknown; from?: unknown };
      note = String(saved.revisionNote ?? ''); from = String(saved.from ?? '');
    } catch { /* older history row */ }
    const last = this.db.prepare(`SELECT agent,coalesce(resulting_session_id,session_id) AS session FROM engineering_delivery_attempts
      WHERE owner_id=? AND report_id=? ORDER BY attempt DESC LIMIT 1`).get(this.owner, job.report_id);
    const sessionId = last && validSessionId(last.session) ? String(last.session) : null;
    const tool = last && (agentKinds as readonly string[]).includes(String(last.agent)) ? String(last.agent) as AgentKind : null;
    return { note: note || '按原目标接着做。', from, previous: prior ? String(prior.detail) : '', tool, sessionId };
  }

  private previous(job: Job): PreviousEngineeringAttempt | null {
    const row = this.db.prepare(`SELECT attempt,agent,session_id,resulting_session_id,state FROM engineering_delivery_attempts
      WHERE owner_id=? AND report_id=? ORDER BY attempt DESC LIMIT 1`).get(this.owner, job.report_id);
    return row ? { sourceRef: `engineering-delivery:${job.report_id}:attempt:${row.attempt}`,
      attempt: Number(row.attempt), agent: String(row.agent), sessionId: row.session_id as string | null,
      resultingSessionId: row.resulting_session_id as string | null, state: String(row.state) } : null;
  }

  private artifactExclusions(job:Job,workspace:string) {
    if (job.artifact_exclusions != null) return JSON.parse(job.artifact_exclusions) as string[];
    const editorial=parseScope(job.goal).editorial;
    const target=editorial && this.db.prepare('SELECT workspace FROM projects WHERE owner_id=? AND id=?').get(this.owner,editorial.projectId);
    const path=target ? relativePath(resolve(workspace),resolve(String(target.workspace),'drafts')) : null;
    const exclusions=path && !path.startsWith('..'+sep) && path !== '..' && !path.startsWith(sep) ? [path.split(sep).join('/')] : [];
    job.artifact_exclusions=JSON.stringify(exclusions);
    this.db.prepare('UPDATE engineering_delivery SET artifact_exclusions=? WHERE owner_id=? AND report_id=? AND artifact_exclusions IS NULL')
      .run(job.artifact_exclusions,this.owner,job.report_id);
    return exclusions;
  }

  cancel(raw:unknown) {
    const input = z.strictObject({ reportId:id,attempt:z.number().int().positive(),note:z.string().trim().max(4000).optional() }).parse(raw);
    input.reportId = this.recordId(input.reportId);
    const result = this.governance.departmentTransaction(() => {
      const job = this.db.prepare('SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=?')
        .get(this.owner,input.reportId,input.attempt) as Job|undefined;
      if (!job) return;
      if (job.cancel_requested_at != null) return { job, replayed:true };
      const operationId=`engineering:${job.report_id}:${job.attempt_count}`;
      const use=this.config.workspaces?.sessionForOperation(operationId)?.uses.find(item=>item.operationId===operationId);
      const execution=executionAttempt(this.db,this.owner,operationId);
      const inFlight = this.controllers.has(job.report_id) || ['running','interrupted','unknown_start','awaiting_worker','draining'].includes(job.state)
        || use?.state==='unknown' || use?.state==='launching' || ['launch_committed','running','unknown'].includes(execution?.state ?? '');
      const next = inFlight ? 'draining' : 'cancelled';
      const now = this.now();
      revokeExecution(this.db,this.owner,operationId,now);
      this.db.prepare(`UPDATE engineering_delivery SET cancel_requested_at=?,state=?,exit_confirmed=?,retry_at=NULL,
        wait_reason=?,detail=?,finished_at=? WHERE owner_id=? AND report_id=?`)
        .run(now,next,inFlight ? 0 : 1,inFlight ? 'cancellation_pending' : 'cancelled',
          input.note ?? '老板取消本委托',inFlight ? null : now,this.owner,job.report_id);
      if (job.ticket_key) this.timeline.record({ ticketKey: job.ticket_key,
        kind: ticketStatusOf(job.state) === ticketStatusOf(next) ? 'note' : 'status', from: job.state, to: next,
        actor: 'owner', reason: input.note ?? '老板取消本委托', reportId: job.report_id, attempt: job.attempt });
      return { job, replayed:false };
    });
    if (!result) return false;
    if (result.replayed) return true;
    const {job}=result;
    for (const session of this.config.workspaces?.sessions({taskRef:this.taskRef(job)}) ?? []) {
      for (const use of session.uses.filter(item=>item.state==='prepared'))
        this.config.workspaces!.cancelPrepared(session.sessionRef,{operationId:use.operationId,reason:'engineering_work_cancelled'});
    }
    this.stopAfterCommit(job,'draining','老板取消本委托');
    return true;
  }

  private confirmLocalCancellation(job:Job,evidence:string,actor:TicketActor='system') {
    return this.governance.departmentTransaction(() => {
      const current = this.db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=?
        AND attempt_count=? AND cancel_requested_at IS NOT NULL AND state='draining'`)
        .get(this.owner,job.report_id,job.attempt,job.attempt_count) as Job|undefined;
      if (!current) return false;
      const registry=this.config.workspaces, operationId=`engineering:${job.report_id}:${job.attempt_count}`;
      const session=registry?.sessionForOperation(operationId), use=session?.uses.find(item=>item.operationId===operationId);
      if (session && use && ['launching','unknown'].includes(use.state)) {
        const result=registry!.reconcileSession(session.sessionRef,{operationId,processStopped:true,evidence});
        if (result.status==='denied') return false;
      } else if (session && use?.state==='prepared') {
        const result=registry!.cancelPrepared(session.sessionRef,{operationId,reason:'engineering_work_cancelled'});
        if (result.status==='denied') return false;
      }
      this.db.prepare(`UPDATE engineering_delivery_attempts SET state='cancelled',finished_at=coalesce(finished_at,?)
        WHERE owner_id=? AND report_id=? AND attempt=? AND state IN ('running','interrupted','unknown')`)
        .run(this.now(),this.owner,job.report_id,job.attempt_count);
      this.db.prepare(`UPDATE engineering_delivery SET state='cancelled',exit_confirmed=1,finished_at=?,retry_at=NULL,wait_reason='cancelled'
        WHERE owner_id=? AND report_id=?`).run(this.now(),this.owner,job.report_id);
      if (job.ticket_key) this.timeline.record({ ticketKey: job.ticket_key, from: 'draining', to: 'cancelled',
        actor, reason: '已核实停止：' + evidence, reportId: job.report_id, attempt: job.attempt });
      return true;
    });
  }

  private readonly stopObservedAt = new Map<string,number>();

  private dshReceiptTarget(job:Job):DshReceiptTarget|undefined {
    const operationId=`engineering:${job.report_id}:${job.attempt_count}`;
    const session=this.config.workspaces?.sessionForOperation(operationId),use=session?.uses.find(item=>item.operationId===operationId);
    if (session?.backend!=='dsh' || session.projectId!==job.project_id || session.employeeId!==job.employee_id
      || !session.nativeSessionId || !use?.dshCheckpoint || use.attempt!==job.attempt_count || use.executionRef!==operationId
      || !['launching','unknown'].includes(use.state)) return undefined;
    return {operationId,sessionRef:session.sessionRef,nativeSessionId:session.nativeSessionId,checkpoint:use.dshCheckpoint};
  }

  private pickSameDshReceipt(job:Job,target:DshReceiptTarget) {
    const saved=this.dshReceiptTarget(job);
    return saved?.operationId===target.operationId && saved.sessionRef===target.sessionRef && saved.nativeSessionId===target.nativeSessionId
      && saved.checkpoint.afterSeq===target.checkpoint.afterSeq && saved.checkpoint.promptDigest===target.checkpoint.promptDigest;
  }

  private async probeDshReceipt(job:Job,target:DshReceiptTarget,manual:boolean,signal?:AbortSignal) {
    if (signal?.aborted) return {checked:false as const};
    const claim=claimDshReceiptCheck(this.db,this.owner,target,this.now(),manual);
    if (!claim) return {checked:false as const};
    const observed=await (this.config.observeDshTurn??readDshJournalTurn)(target.nativeSessionId,target.checkpoint).catch(()=>undefined);
    // A changed generation, native session, checkpoint, or check claim cannot
    // allow an old disk read to settle a different turn.
    const current=this.db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=? AND attempt_count=?
      AND state=? AND goal=? AND project_version=? AND exit_confirmed=0`)
      .get(this.owner,job.report_id,job.attempt,job.attempt_count,job.state,job.goal,job.project_version) as Job|undefined;
    const eligible=!signal?.aborted && !!current && this.pickSameDshReceipt(current,target);
    const label:DshCheckEvidence=observed?.state==='completed'?'terminal_output':observed?.state==='idle'?'terminal_without_output'
      :observed?.state==='failed'?observed.reason:observed?.state==='running'?'running':'unavailable';
    const recorded=finishDshReceiptCheck(this.db,this.owner,target,claim,this.now(),eligible?label:null);
    return {checked:true as const,observed:eligible&&recorded?observed:undefined};
  }

  private confirmClosedDsh(job:Job,target:DshReceiptTarget,evidence:string) {
    return this.governance.departmentTransaction(()=>{
      const current=this.db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=?
        AND attempt=? AND attempt_count=? AND state='done' AND exit_confirmed=0`)
        .get(this.owner,job.report_id,job.attempt,job.attempt_count) as Job|undefined;
      if (!current || !this.pickSameDshReceipt(current,target)) return false;
      const settled=this.config.workspaces!.reconcileSession(target.sessionRef,{operationId:target.operationId,processStopped:true,evidence});
      if (settled.status!=='recorded') return false;
      this.db.prepare(`UPDATE engineering_delivery SET exit_confirmed=1,retry_at=NULL,wait_reason=NULL WHERE owner_id=? AND report_id=?`)
        .run(this.owner,job.report_id);
      this.db.prepare(`UPDATE engineering_delivery_attempts SET state='unknown',finished_at=coalesce(finished_at,?)
        WHERE owner_id=? AND report_id=? AND attempt=? AND state IN ('running','interrupted')`)
        .run(this.now(),this.owner,job.report_id,job.attempt_count);
      return true;
    });
  }

  private async reconcileStoppedDsh(job:Job,target:DshReceiptTarget,manual:boolean,signal?:AbortSignal) {
    const check=await this.probeDshReceipt(job,target,manual,signal);
    if (!check.checked || !check.observed || signal?.aborted || check.observed.state==='running') return false;
    const evidence='原 DSH 回合有可核对的结束记录';
    if (job.state==='draining') return this.confirmLocalCancellation(job,evidence);
    const confirmed=this.confirmClosedDsh(job,target,evidence);
    if (confirmed) {
      try { this.continueWithPendingNotes(job.report_id); } catch { /* keep notes durable */ }
    }
    return confirmed;
  }

  /** Terminal evidence can settle a withdrawn turn, not promote its work. */
  private async reconcileCancelledExecutions(signal?:AbortSignal) {
    const rows=this.db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=? AND exit_confirmed=0
      AND ((state='draining' AND cancel_requested_at IS NOT NULL) OR (state='done' AND attempt_count>0))
      ORDER BY cancel_requested_at,rowid`).all(this.owner) as unknown as Job[];
    const live=new Set(rows.map(job=>job.report_id));
    for(const id of this.stopObservedAt.keys()) if (!live.has(id)) this.stopObservedAt.delete(id);
    let changed=false, probes=0;
    for (const job of rows) {
      if (signal?.aborted || probes>=4) break;
      if (this.controllers.has(job.report_id)) continue;
      const target=this.dshReceiptTarget(job);
      if (target) {
        const plan=dshReceiptCheckStatus(this.db,this.owner,target);
        if (plan && (plan.nextCheckAt===null || plan.nextCheckAt>this.now())) continue;
        probes++;
        changed=await this.reconcileStoppedDsh(job,target,false,signal)||changed;
        continue;
      }
      if (job.state!=='draining' || this.now()-(this.stopObservedAt.get(job.report_id)??-Infinity)<5_000) continue;
      this.stopObservedAt.set(job.report_id,this.now());
      probes++;
      const operationId=`engineering:${job.report_id}:${job.attempt_count}`,session=this.config.workspaces?.sessionForOperation(operationId);
      const use=session?.uses.find(item=>item.operationId===operationId);
      const evidence=!job.attempt_count?'派单已取消，尚未登记启动'
        :use?.state==='finished'&&['completed','failed'].includes(use.receipt?.outcome??'')?'已留存原执行的终止回执'
        :session?.backend!=='dsh'&&this.workerAlive(job.worker_pid)===false?'登记的本地 worker 已退出':undefined;
      if (evidence) changed=this.confirmLocalCancellation(job,evidence)||changed;
    }
    return changed;
  }

  /** Owner asks the daemon to read the original journal, not to assert exit or replay the request. */
  async recheckDshReceipt(raw:unknown) {
    const input=z.strictObject({reportId:id,attempt:z.number().int().positive()}).parse(raw);
    const reportId=this.recordId(input.reportId);
    const job=this.db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=?
      AND state IN ('interrupted','awaiting_worker','draining','done') AND exit_confirmed=0`)
      .get(this.owner,reportId,input.attempt) as Job|undefined;
    const target=job && this.dshReceiptTarget(job);
    if (!job || !target || this.controllers.has(reportId) || this.removing.has(reportId)) return {ok:false as const};
    if (job.state==='draining' || job.state==='done') await this.reconcileStoppedDsh(job,target,true);
    else await this.executeJob(job,undefined,true);
    return {ok:true as const,receiptCheck:dshReceiptCheckStatus(this.db,this.owner,target)};
  }

  private async recordArtifact(job: Job, scope: Scope, workspace: string) {
    const row=this.db.prepare(`SELECT context FROM engineering_delivery_attempts WHERE owner_id=? AND report_id=? AND attempt=?`)
      .get(this.owner,job.report_id,job.attempt_count);
    const baseline=row ? (JSON.parse(String(row.context)) as AttemptContext).worktreeBaseline : undefined;
    const inSameCheckout=baseline?.workspace===realpathSync(workspace);
    const [artifactDigest,artifact] = await Promise.all([
      engineeringArtifactDigest(workspace,undefined,this.artifactExclusions(job,workspace)),
      inSameCheckout ? engineeringArtifact(workspace,scope.baseCommit ?? baseline!.head,baseline)
        : scope.baseCommit ? engineeringArtifact(workspace,scope.baseCommit) : null,
    ]);
    return this.governance.departmentTransaction(() => {
      this.eligible(job,'execution');
      const current=this.db.prepare(`UPDATE engineering_delivery SET artifact_summary=?,artifact_digest=? WHERE owner_id=?
        AND report_id=? AND attempt=? AND attempt_count=? AND cancel_requested_at IS NULL
        AND state IN ('running','interrupted','awaiting_worker')`)
        .run(artifact,artifactDigest,this.owner,job.report_id,job.attempt,job.attempt_count).changes;
      if (!current) throw new Error('工程交付已经不是当前尝试');
      invalidateEngineeringHandoff(this.db, this.owner, job.report_id, job.attempt, artifactDigest);
      return artifact;
    });
  }

  // The agent's whole account is the result: the secretary reads it and asks the Owner whether it is done or needs
  // more. A lab prototype has its own review in the laboratory, so it is done as soon as the account is back.
  private async accept(job: Job, scope: Scope, workspace: string, said: string | undefined) {
    this.eligible(job, 'execution');
    const artifact = await this.recordArtifact(job,scope,workspace);
    if (said === undefined) return this.finish(job, 'blocked', `「${scope.goal}」agent 没有回话就结束了，不知道做到哪一步，没有自动重试。先看一眼项目现状。`, 'system');
    const { status, account } = agentStatus(said);
    const files = changedFiles(artifact);
    const where = `改动在 ${workspace}${scope.branch ? ' 的分支 ' + scope.branch : ''}${job.worktree ? (scope.agentCheckout ? '，位于独立工作树' : '，还没合进主目录') : ''}。`
      + (files.length ? `改了 ${files.length} 个文件：${files.slice(0, 12).join('、')}${files.length > 12 ? ' 等' : ''}。` : '');
    const outcome = status === 'blocked' ? 'blocked' : scope.parentExplorationId ? 'done' : 'in_review';
    return this.finish(job, outcome, `「${scope.goal}」${outcome === 'blocked' ? '卡住了，缺的东西在 agent 的说明里' : '做完了'}，下面是 agent 的说明。`
      + `${account ? '\n\n' + account : ''}\n\n${where}`);
  }

  private prepareTaskSession(job:Job,scope:Scope,agent:Agent,workspace:string,context:EngineeringContext,
    selectedSessionId:string|null,attempt:number,revision=false):TrackedEngineeringTurn|undefined {
    const registry=this.config.workspaces;
    if (!registry) return;
    if (!job.employee_id) throw new Error('旧工程单尚未关联实际员工，需先明确接手人');
    const operationId=`engineering:${job.report_id}:${attempt}`,taskRef=this.taskRef(job);
    // Patrol also uses parent_request_id to reference a Goal or Commitment.
    // Only actual WorkRequest IDs are subject to WorkRequest acceptance checks.
    const workRequest=job.parent_request_id && this.db.prepare(
      'SELECT 1 FROM work_requests WHERE owner_id=? AND project_id=? AND id=?'
    ).get(this.owner,job.project_id,job.parent_request_id);
    const input:SessionInput={operationId,employeeId:job.employee_id,scopeKind:'project',projectId:job.project_id,taskRef,
      ...(workRequest?{workRequestId:job.parent_request_id!}:{}),executionRef:operationId,attempt,backend:agent.kind,cwd:workspace,
      mode:'auto',contextDigest:createHash('sha256').update(JSON.stringify({goal:scope.goal,
        projectVersion:job.project_version,employee:context.employee,memories:context.memories})).digest('hex'),
      contextSnapshot:context};
    const known=registry.sessions({taskRef}).find(item=>item.nativeSessionId===selectedSessionId && item.backend===agent.kind);
    // A revision names the task's own session. The registry resumes it while its guard still holds; if the employee,
    // their memories, the project version, backend or directory changed, it starts a successor session instead.
    if (revision && known) input.sessionRef=known.sessionRef;
    const requested=job.requested_session ? sessionRequest.parse(JSON.parse(job.requested_session)) : null;
    const prepared=selectedSessionId && requested?.mode==='resume' && !known
      ? registry.adoptProjectSession(input,{nativeSessionId:selectedSessionId,sourceRef:job.report_id,
        capabilities:nativeSessionCapabilities(selectedSessionId)}) : registry.beginSession(input);
    if (prepared.status==='waiting') throw new DepartmentUnavailable(prepared.reason,this.now()+5_000);
    if (prepared.status==='denied') throw new Error('工程会话暂不可执行：'+prepared.reason);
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
      taskRef:this.taskRef(job),storage:'registry' as const};
    const prefix=`engineering/${job.report_id}/attempt-${job.attempt_count}`;
    let launched=false,inputRef:string|undefined,raw='',native:NativeSessionReceipt|undefined;
    const retainNative=()=>{
      if (raw) registry.saveArtifact({...scope,operationId:operationId+':native-output',
        relativePath:prefix+'/native-output.txt',content:retainBounded(raw,'agent 原始输出'),mediaType:'text/plain'});
      if (native) registry.saveArtifact({...scope,operationId:operationId+':native-receipt',
        relativePath:prefix+'/native-receipt.json',content:JSON.stringify(native,null,2)+'\n',mediaType:'application/json'});
    };
    try {
      const input=JSON.stringify({prompt,context:turn.context},null,2)+'\n';
      const inputDigest=createHash('sha256').update(input).digest('hex');
      inputRef=registry.saveArtifact({...scope,operationId:operationId+':input:'+inputDigest,
        relativePath:prefix+'/input-'+inputDigest+'.json',content:input,mediaType:'application/json'}).id;
      const onNative:AgentSessionTurn['onNative']=receipt=>{
        const result=registry.recordNative(session.sessionRef,{...receipt,operationId});
        if (result.status==='denied') throw new Error(result.reason);
        native=receipt;
      };
      const observed=Object.assign((stdout:string)=>{raw=stdout;record(stdout);},{callId:record.callId});
      signal.throwIfAborted();
      launched=true;
      const result=await this.run(agent,workspace,prompt,signal,observed,{...turn,sessionId:session.nativeSessionId,cwd:session.cwd,onNative,
        onDshTurn: checkpoint => registry.recordDshCheckpoint(session.sessionRef, operationId, checkpoint) });
      if (typeof result==='object' && result.sessionId && result.sessionId!==native?.nativeSessionId) onNative({backend:agent.kind,cwd:session.cwd,nativeSessionId:result.sessionId,
        capabilities:nativeSessionCapabilities(result.sessionId)});
      const text=typeof result==='string'?result:result?.text;
      retainNative();
      const output=text===undefined?undefined:registry.saveArtifact({...scope,operationId:operationId+':output',
        relativePath:prefix+'/output.txt',content:retainBounded(text,'本轮回复'),mediaType:'text/plain'});
      const finished=registry.finishSession(session.sessionRef,{operationId,outcome:text===undefined?'unknown':'completed',outputRef:output?.id,
        checkpoint:{inputRef},evidence:{departmentCallId:record.callId ?? null,reportId:job.report_id,attempt:job.attempt_count}});
      if (finished.status==='denied') throw new Error(finished.reason);
      if (finished.receipt.reason==='execution_revoked') return undefined;
      return result;
    } catch(error) {
      try { retainNative(); } catch { /* Preserve the original uncertainty even if evidence cannot be written. */ }
      // A local CLI that already exited (for example refused its working directory) has a known end.
      registry.finishSession(session.sessionRef,{operationId,outcome:launched && !processExited(error)?'unknown':'failed',checkpoint:{inputRef},
        reason:String((error as Error).message ?? error).slice(0,2000)});
      throw error;
    }
  }

  private reconcileStoppedSessions(job:Job,wholeJobStopped=false) {
    const registry=this.config.workspaces;
    if (!registry) return;
    for (const session of registry.sessions({taskRef:this.taskRef(job)})) {
      // Older jobs may still hold a 'tool' session for a separate check process. The author's worker PID proves
      // nothing about it; only an explicit whole-job stop confirmation releases it.
      if (session.backend==='tool' && !wholeJobStopped) continue;
      for (const use of session.uses.filter(item=>['prepared','launching','unknown'].includes(item.state))) {
        const result=use.state==='prepared'
          ? registry.finishSession(session.sessionRef,{operationId:use.operationId,outcome:'failed',reason:'stopped_before_native_launch'})
          : registry.reconcileSession(session.sessionRef,{operationId:use.operationId,processStopped:true,
            evidence:`工程恢复已核对原 worker 停止；report=${job.report_id}, pid=${job.worker_pid ?? 'owner-confirmed'}。这不代表原调用成功。`});
        if (result.status==='denied') throw new Error(result.reason);
      }
    }
  }

  private async readAgentCheckout(job:Job,scope:Scope,root:string,workspace:string,text:string,treesBefore?:Set<string>) {
    const lines=text.split('\n');
    const prefix=/^\s*执行目录[：:]\s*/;
    const receipt=lines.findLastIndex(line=>prefix.test(line));
    const path=receipt===-1 ? undefined : lines.splice(receipt,1)[0]!.replace(prefix,'').trim().replace(/^`([^`]+)`$/,'$1');
    const account=lines.join('\n');
    if (!path && scope.agentCheckout!=='required') {
      // Without a receipt the work is recorded where the session ran. If a worktree appeared during this turn that no
      // ticket owns, the agent probably worked there: say so instead of silently pointing at the project checkout.
      // While another ticket of the project runs, a new worktree may be that ticket's, not yet recorded: say nothing.
      const sibling=this.db.prepare(`SELECT 1 FROM engineering_delivery WHERE owner_id=? AND project_id=? AND report_id<>?
        AND state IN ('running','awaiting_worker')`).get(this.owner,job.project_id,job.report_id);
      const owned=new Set((this.db.prepare(`SELECT worktree FROM engineering_delivery WHERE owner_id=? AND worktree IS NOT NULL`)
        .all(this.owner) as {worktree:string}[]).map(row=>row.worktree));
      const fresh=treesBefore && !sibling ? [...await linkedWorktrees(root)].filter(tree=>!treesBefore.has(tree) && !owned.has(tree)) : [];
      return {workspace,text:fresh.length ? account+'\n\n（Agent 新建了 worktree '+fresh.join('、')+'，但没写执行目录，按 '+workspace+' 记录。）' : account};
    }
    const canonicalRoot=realpathSync(root);
    const checkout=path?.startsWith('/') ? await linkedCheckout(canonicalRoot,path) : undefined;
    if (checkout) {
      const other=this.db.prepare(`SELECT 1 FROM engineering_delivery WHERE owner_id=? AND report_id<>? AND worktree=?
        AND state NOT IN ('done','cancelled')`).get(this.owner,job.report_id,checkout);
      if (scope.agentCheckout==='main' || other || (job.worktree && checkout!==job.worktree)) {
        return {workspace,text:account,reason:'Agent 报告的工作树与工单要求或已有执行目录冲突。'};
      }
      this.db.prepare('UPDATE engineering_delivery SET worktree=? WHERE owner_id=? AND report_id=?')
        .run(checkout,this.owner,job.report_id);
      job.worktree=checkout;
      return {workspace:checkout,text:account};
    }
    if (path?.startsWith('/') && sessionDirectory(path,canonicalRoot) && !job.worktree && scope.agentCheckout!=='required') {
      return {workspace:canonicalRoot,text:account};
    }
    return {workspace,text:account,reason:'未收到符合工单要求、可核实的执行目录。'};
  }

  /** Record the checkout DSH reports, after Git confirms that this is a linked checkout of the project. DSH also
   * allocates the branch; the ticket's planned branch was never created, so keep the one that really holds the work. */
  private async recordDshCheckout(job: Job, scope: Scope, root: string, tree: DshWorktree) {
    if (realpathSync(tree.repositoryRoot)!==realpathSync(root) || tree.baseCommit!==scope.baseCommit
      || (job.worktree && job.worktree!==tree.path) || await linkedCheckout(root,tree.path)!==tree.path) {
      throw new Error('DSH 返回的工作树与工单不一致，需要核对原会话');
    }
    // Delivery reports and the ticket page read scope.branch, so persist the branch DSH actually checked out.
    if (scope.branch!==tree.branch) {
      scope.branch=tree.branch;
      job.goal=JSON.stringify(scope);
    }
    this.db.prepare('UPDATE engineering_delivery SET worktree=?,goal=? WHERE owner_id=? AND report_id=?')
      .run(tree.path,job.goal,this.owner,job.report_id);
    job.worktree=tree.path;
    return tree.path;
  }

  private async recoverTaskSession(job: Job, scope: Scope, workspace: string, signal: AbortSignal,manual=false) {
    const registry = this.config.workspaces;
    const operationId = `engineering:${job.report_id}:${job.attempt_count}`;
    const session = registry?.sessionForOperation(operationId);
    const use = session?.uses.find(item => item.operationId === operationId);
    if (!registry || !session || !use) return false;

    let reply: string | undefined;
    if (use.receipt?.outcome === 'completed' && use.receipt.outputRef) {
      const saved = registry.readArtifact(use.receipt.outputRef);
      if (saved.status !== 'read' || saved.encoding !== 'utf8')
        throw new Error('已保存的工程回执暂不可读取，没有重复派工。');
      reply = saved.content;
    } else if (use.state !== 'finished' || use.receipt?.outcome !== 'failed') {
      if (job.worker_pid || session.backend !== 'dsh' || !session.nativeSessionId
        || !['launching', 'unknown'].includes(use.state)) return false;
      const target=this.dshReceiptTarget(job);
      const probe=target && await this.probeDshReceipt(job,target,manual,signal);
      const observed=probe?.checked ? probe.observed : undefined;
      signal.throwIfAborted();
      this.eligible(job, 'execution');
      if (!observed || observed.state === 'running') {
        const plan=target&&dshReceiptCheckStatus(this.db,this.owner,target);
        const nextCheck=plan?.nextCheckAt??null;
        this.db.prepare(`UPDATE engineering_delivery SET state='awaiting_worker',retry_at=?,wait_reason=?
          WHERE owner_id=? AND report_id=? AND attempt=? AND attempt_count=? AND exit_confirmed=0 AND cancel_requested_at IS NULL
            AND state IN ('interrupted','awaiting_worker')`)
          .run(nextCheck!==null?Math.max(this.now()+1_000,nextCheck):null,
            !target?'dsh_receipt_checkpoint_missing':nextCheck===null?'dsh_receipt_needs_attention'
            :observed?.state==='running'?'dsh_still_running':'dsh_status_unavailable',
            this.owner,job.report_id,job.attempt,job.attempt_count);
        return true;
      }
      if (observed.state === 'completed') reply = observed.text;
      const outputRef = reply === undefined ? undefined : registry.saveArtifact({
        projectId:job.project_id,employeeId:job.employee_id!,sessionRef:session.sessionRef,taskRef:this.taskRef(job),
        operationId:operationId+':output',relativePath:`engineering/${job.report_id}/attempt-${job.attempt_count}/output.txt`,
        content:reply,mediaType:'text/plain',storage:'registry',
      }).id;
      const reconciled = registry.reconcileSession(session.sessionRef, { operationId, processStopped:true,
        evidence:outputRef ? 'DSH 已空闲，并取回本轮提交之后对应的回复。' : 'DSH 已空闲，没有核实到属于本轮的回复。',
        outcome:outputRef ? 'completed' : 'failed', ...(outputRef ? { outputRef } : {}) });
      if (reconciled.status === 'denied') throw new Error(reconciled.reason);
      if (reconciled.receipt.reason==='execution_revoked') {
        this.finish(job,'blocked','旧执行已撤销，收回的回执只用于确认停止，不采纳交付。','system');
        return true;
      }
    }

    if (scope.dshOwnsWorktree && session.backend==='dsh') {
      const tree=session.nativeSessionId && await (this.config.readDshWorktree ?? dshReadWorktree)(session.nativeSessionId);
      if (tree) workspace=await this.recordDshCheckout(job,scope,realpathSync(this.eligible(job,'execution')),tree);
      else if (reply!==undefined) throw new Error('无法核实 DSH 的原工作树，交付尚未确认');
      else {
        this.finish(job,'blocked','DSH 尚未交回可核实的工作树和结果，请在原会话核对。','system');
        return true;
      }
    }
    if (scope.agentCheckout && !scope.dshOwnsWorktree && reply!==undefined) {
      const reported=await this.readAgentCheckout(job,scope,this.eligible(job,'execution'),workspace,reply);
      if (reported.reason) {
        this.finish(job,'blocked',reported.reason+'\n'+reported.text,'system');
        return true;
      }
      workspace=reported.workspace;
      reply=reported.text;
    }
    const checkout = await checkoutReference(workspace);
    signal.throwIfAborted();
    this.eligible(job, 'execution');
    this.governance.departmentTransaction(() => {
      this.db.prepare(`UPDATE engineering_delivery_attempts SET resulting_session_id=coalesce(?,resulting_session_id),
        state=?,finished_at=coalesce(finished_at,?) WHERE owner_id=? AND report_id=? AND attempt=?`)
        .run(session.nativeSessionId, reply === undefined ? 'unknown' : 'done', this.now(), this.owner, job.report_id, job.attempt_count);
      this.db.prepare('UPDATE engineering_delivery SET exit_confirmed=1,checkout=? WHERE owner_id=? AND report_id=? AND attempt=?')
        .run(checkout, this.owner, job.report_id, job.attempt);
    });
    await this.accept(job, scope, workspace, reply);
    return true;
  }

  private worktreesCheckedAt = Number.NEGATIVE_INFINITY;
  /** Tickets whose worktree is being removed right now. next() does not start them until the removal is recorded. */
  private removing = new Set<string>();

  /** A closed ticket gives its worktree back, like Claude Code's own worktrees: Done (his word or a merged PR) or
   * Cancelled, and nothing in it would be lost. A worktree with uncommitted or unpushed work is kept, says why on the
   * project page, and is looked at again later. A reopened ticket creates it again at the same path. */
  async cleanupWorktrees(signal?: AbortSignal) {
    const now = this.now();
    // A Done ticket may still hold the worker it could not stop; check before deciding its worktree is free.
    this.reconcileClosedExecutions();
    if (now - this.worktreesCheckedAt < 60_000) return false;
    this.worktreesCheckedAt = now;
    const rows = this.db.prepare(`SELECT j.*,p.workspace AS root FROM engineering_delivery j
      JOIN projects p ON p.owner_id=j.owner_id AND p.id=j.project_id
      WHERE j.owner_id=? AND j.state IN ('done','cancelled') AND j.worktree IS NOT NULL AND j.worktree_removed_at IS NULL
        AND coalesce(json_extract(j.goal,'$.dshOwnsWorktree'),0)=0 AND json_extract(j.goal,'$.agentCheckout') IS NULL
        AND (j.worktree_checked_at IS NULL OR j.worktree_checked_at<=?)
      ORDER BY j.worktree_checked_at IS NOT NULL,j.worktree_checked_at,j.rowid LIMIT 20`)
      .all(this.owner, now - worktreeRecheckMs) as unknown as Array<Job & { root: string }>;
    let changed = false;
    for (const job of rows) {
      signal?.throwIfAborted();
      if (this.active.has(job.report_id) || this.controllers.has(job.report_id)) continue;
      this.removing.add(job.report_id);
      try { changed = await this.cleanupWorktree(job) || changed; } finally { this.removing.delete(job.report_id); }
    }
    return await this.reconcileCancelledExecutions(signal)||changed;
  }

  private async cleanupWorktree(job: Job & { root: string }) {
    // Done may keep a worker that was never registered in this process. Its worktree stays until that exit is
    // confirmed by observation or by confirmStopped; removing it now could pull the directory out from under it.
    if (job.attempt_count > 0 && !job.exit_confirmed)
      return this.db.prepare(`UPDATE engineering_delivery SET worktree_checked_at=?,worktree_kept=?
        WHERE owner_id=? AND report_id=? AND worktree_removed_at IS NULL`)
        .run(this.now(),'原 worker 还没确认退出',this.owner,job.report_id).changes > 0;
    // Another ticket resumed a session in this worktree, open or closed: it would come back to this very directory, and
    // only this ticket knows how to restore it.
    const shared = () => Boolean(this.db.prepare(`SELECT 1 FROM engineering_delivery WHERE owner_id=? AND report_id<>?
      AND (json_extract(goal,'$.checkout')=? OR (worktree=? AND state NOT IN ('done','cancelled')))`)
      .get(this.owner, job.report_id, job.worktree, job.worktree));
    // 编辑部 hashes the delivered files again before writing, reviewing and publishing an article about them.
    const editorial = () => Boolean(parseScope(job.goal).editorial)
      || Boolean(existingEngineeringHandoff(this.db, this.owner, job.report_id));
    const closed = () => Boolean(this.db.prepare(`SELECT 1 FROM engineering_delivery j JOIN projects p
      ON p.owner_id=j.owner_id AND p.id=j.project_id WHERE j.owner_id=? AND j.report_id=? AND j.attempt=?
      AND j.worktree=? AND j.goal=? AND j.worktree_removed_at IS NULL AND j.state IN ('done','cancelled')
      AND (j.attempt_count=0 OR j.exit_confirmed=1) AND p.workspace=?`)
      .get(this.owner, job.report_id,job.attempt,job.worktree,job.goal,job.root));
    const outcome = (result:{ removed:boolean; reason?:string })=>this.db.prepare(`UPDATE engineering_delivery
      SET worktree_checked_at=?,worktree_removed_at=?,worktree_kept=?
      WHERE owner_id=? AND report_id=? AND worktree_removed_at IS NULL`)
      .run(this.now(), result.removed ? this.now() : null, result.removed ? null : result.reason ?? null,
        this.owner, job.report_id).changes > 0;
    if (shared()) return outcome({removed:false,reason:'另一张单也在用'});
    if (editorial()) return outcome({removed:false,reason:'编辑部写稿还要用这份改动'});

    let operationId:string|undefined;
    let result:{removed:boolean;reason?:string};
    let exitObserved=true;
    try {
      const root=await realpath(job.root);
      const path=this.config.workspaces?.resolveProjectPath(job.project_id,job.worktree!) ?? job.worktree!;
      const footprint=await ticketCleanupFootprint(root,path);
      const paths=[...new Set([root,path,...footprint.paths])];
      // The common gate treats parent and descendant write paths as overlapping. Keep only maximal
      // roots, so hundreds of ordinary .worktrees/ checkouts still take just one slot in the lock spec.
      const covered=paths.filter(path=>!paths.some(parent=>parent!==path&&path.startsWith(parent.endsWith(sep)?parent:parent+sep)));
      const resources:ExecutionResource[]=[{kind:'git_layout_cleanup',key:footprint.layoutKey},
        ...covered.map(key=>({kind:'write_path' as const,key})),
        ...(footprint.gitRef?[{kind:'git_ref' as const,key:footprint.gitRef}]:[])];
      if (resources.length>16) return outcome({removed:false,reason:'仓库外的工作树过多，无法确认可独占清理'});
      const candidate='engineering-worktree-cleanup:'+job.report_id+':'+randomUUID();
      const unconfirmedLegacy=()=>Boolean(this.db.prepare(`SELECT 1 FROM engineering_delivery j JOIN projects p
        ON p.owner_id=j.owner_id AND p.id=j.project_id
        WHERE j.owner_id=? AND j.report_id<>? AND (j.project_id=? OR p.workspace=? OR j.worktree=?)
        AND j.attempt_count>0 AND j.exit_confirmed=0
        AND NOT EXISTS(SELECT 1 FROM execution_attempts a WHERE a.owner_id=j.owner_id
          AND a.operation_id='engineering:'||j.report_id||':'||j.attempt_count)`)
        .get(this.owner,job.report_id,job.project_id,job.root,job.worktree));
      const authorized=()=>closed()&&!shared()&&!editorial()&&!unconfirmedLegacy();
      if (unconfirmedLegacy()) return outcome({removed:false,reason:'原项目还有未确认退出的旧执行'});
      const admitted=beginExecution(this.db,{ownerId:this.owner,domain:'engineering',taskId:'cleanup:'+job.report_id,
        operationId:candidate,lane:'legacy',inputVersion:String(job.attempt),now:this.now(),occupiesSlot:false,
        resources,authorize:authorized});
      if (admitted.status!=='committed') return outcome({removed:false,
        reason:admitted.status==='blocked'&&admitted.reason==='execution_not_authorized'
          ? '工单已重开或仍在使用工作树' : '等待已登记或结果未确认的执行释放工作树'});
      operationId=candidate;
      const branch=parseScope(job.goal).branch;
      const managedBranch=job.ticket_key&&branch?.startsWith(job.ticket_key+'-')?branch:undefined;
      result=await removeTicketWorktree(root,path,footprint,managedBranch,facts=>{
        if (!authorized() || executionAttempt(this.db,this.owner,candidate)?.state!=='launch_committed') return false;
        // Record the exact checkout before any delete, so a crash cannot forget the delivery's restore identity.
        if (facts) this.db.prepare(`UPDATE engineering_delivery SET worktree_branch=?,worktree_head=?
          WHERE owner_id=? AND report_id=? AND worktree_removed_at IS NULL`)
          .run(facts.branch??null,facts.head??null,this.owner,job.report_id);
        return true;
      });
    } catch (error) {
      const cause=error as Error&{killed?:boolean;signal?:string};
      exitObserved=!cause.killed&&!cause.signal;
      result={removed:false,reason:String(cause.message??error).slice(0,200)};
    }
    return this.governance.departmentTransaction(()=>{
      // The Git calls here are non-detached and awaited. A daemon crash has no finally and leaves the guard
      // in the ledger; restart moves it to unknown rather than inferring exit or replaying the removal.
      if (operationId) recordExecution(this.db,this.owner,operationId,{kind:exitObserved?'stopped':'unknown',now:this.now(),
        evidenceRef:exitObserved?'local-worktree-cleanup-exited':'local-worktree-cleanup-interrupted'});
      return outcome(result);
    });
  }

  private async withWorktreeLayout<T>(root:string,job:Job,prepare:()=>Promise<T>):Promise<T> {
    const key=await ticketGitLayout(root);
    const op='engineering-worktree-prepare:'+job.report_id+':'+randomUUID();
    const admission=beginExecution(this.db,{ownerId:this.owner,domain:'engineering',taskId:'prepare:'+job.report_id,
      operationId:op,lane:'legacy',inputVersion:String(job.attempt),now:this.now(),occupiesSlot:false,resources:[{kind:'git_layout_prepare',key}],
      authorize:()=>Boolean(this.db.prepare(`SELECT 1 FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=?
        AND state=? AND worktree IS ? AND worktree_removed_at IS ? AND cancel_requested_at IS NULL`)
        .get(this.owner,job.report_id,job.attempt,job.state,job.worktree,job.worktree_removed_at??null))});
    if (admission.status!=='committed')
      throw new DepartmentUnavailable('execution_resource_busy',this.now()+5000,'等待原工作树整理退出，再启动本轮');
    let exitObserved=true;
    try { return await prepare(); }
    catch (error) {
      const cause=error as Error&{killed?:boolean;signal?:string};
      exitObserved=!cause.killed&&!cause.signal;
      throw error;
    } finally {
      recordExecution(this.db,this.owner,op,{kind:exitObserved?'stopped':'unknown',now:this.now(),
        evidenceRef:exitObserved?'local-worktree-prepare-exited':'local-worktree-prepare-interrupted'});
    }
  }

  /** How many tickets may run at once: the Owner's setting, capped by an explicit local slot count. */
  maxRunning() {
    return Math.min(engineeringSettings(this.db, this.owner).maxRunning, this.config.maxRunningCap ?? Infinity);
  }

  // slot: the daemon keeps one worker per possible run; a worker beyond the current limit stays idle without scanning.
  async next(signal?: AbortSignal, slot?: number) {
    // From here to executeJob nothing awaits, so workers cannot overshoot the limit.
    const limit = this.maxRunning();
    if ((slot !== undefined && slot >= limit) || this.controllers.size >= limit || signal?.aborted) return false;
    // A crash can commit hand-back before the next attempt is queued. The pending words
    // are durable and must be consumed before this work can settle.
    const handedBack = this.db.prepare(`SELECT report_id FROM engineering_delivery WHERE owner_id=?
      AND (state='in_review' OR (state='done' AND exit_confirmed=1))
      AND pending_notes IS NOT NULL AND cancel_requested_at IS NULL`).all(this.owner);
    for (const row of handedBack) {
      const reportId = String(row.report_id);
      if (!this.active.has(reportId)) {
        try { this.continueWithPendingNotes(reportId); } catch { /* Preserve the pending words for a later check. */ }
      }
    }
    // A Done ticket closed from an unregistered worker had no controller to stop. Settle it as soon as the
    // recorded worker is gone; until then confirmStopped stays its reconciliation entry.
    this.reconcileClosedExecutions();
    const inFlight = [...this.active.values()];
    const query = `SELECT * FROM engineering_delivery WHERE owner_id=? AND (state IN ('queued','interrupted')
      OR (state IN ('awaiting_worker','awaiting_resource') AND retry_at<=?))`;
    const args = [this.owner, this.now()];
    const candidates = this.db.prepare(query + ' ORDER BY rowid').iterate(...args);
    let job: Job | undefined;
    // Secretary work in the same project may run side by side when it is in different checkouts. A ticket that must use
    // its own worktree never works in the project checkout, even before its agent reports the path.
    const placed = (item: Job) => { const goal = parseScope(item.goal); return goal.agentCheckout === 'required' ? 'worktree'
      : goal.agentCheckout ? item.worktree ?? goal.checkout ?? '' : goal.baseCommit || goal.ticketWorkspace ? 'worktree' : goal.checkout ?? ''; };
    for (const row of candidates) {
      const candidate = row as Job;
      if (!this.active.has(candidate.report_id) && !this.removing.has(candidate.report_id) && inFlight.every(other => (other.employee_id !== candidate.employee_id
        && placed(other)==='worktree' && placed(candidate)==='worktree')
        || (other.requested_session && candidate.requested_session && (other.project_id !== candidate.project_id
          || placed(other) !== placed(candidate) || (placed(other) && placed(other) === 'worktree'))))) { job = candidate; break; }
    }
    // Recovery is deliberately lower priority than independent eligible work. The maintenance observer also
    // reconciles old cancellations, so a busy dispatch queue cannot indefinitely starve exit observation.
    if (!job) return this.reconcileCancelledExecutions(signal);
    return this.executeJob(job, signal);
  }

  private async executeJob(job: Job, signal?: AbortSignal,manualDshRecheck=false) {
    this.active.set(job.report_id,job);
    const cancelled = new AbortController();
    this.controllers.set(job.report_id,cancelled);
    signal = signal ? AbortSignal.any([signal,cancelled.signal]) : cancelled.signal;
    let invoked = false;
    let slotDenialGeneration: number | undefined;
    let declaredAgent: AgentKind | undefined, localExited=false;
    const priorExitUnconfirmed=['interrupted','awaiting_worker'].includes(job.state)&&!job.exit_confirmed;
    try {
      const recovering = ['interrupted','awaiting_worker'].includes(job.state);
      let workspace = this.eligible(job, recovering ? 'execution' : 'dispatch');
      const scope = parseScope(job.goal);
      const root = workspace;
      const requested = job.requested_session ? sessionRequest.parse(JSON.parse(job.requested_session)) : null;
      const savedEmployee:EmployeeSnapshot|null = job.employee_snapshot ? JSON.parse(job.employee_snapshot) : this.employeeSnapshot(job.employee_id,job.project_id);
      const preferred=job.requested_runtime ?? savedEmployee?.runtime ?? undefined;
      const fallback=this.agent(preferred ?? savedEmployee?.defaultRuntime ?? undefined);
      let nativeDesktop:DshDesktop|undefined;
      // Only a new desktop DSH ticket delegates allocation. Older tickets and explicit checkouts keep their saved path.
      if (!recovering && !job.worktree && job.attempt_count===0 && scope.agentCheckout==='required' && scope.baseCommit
        && requested?.mode!=='resume' && fallback?.kind==='dsh' && this.config.workspaces
        && (this.run===runDeliveryAgent || this.config.connectDshWorktree)) {
        nativeDesktop=await (this.config.connectDshWorktree ?? (()=>connectDshDesktop({totalMs:agentTimeoutMs})))().catch(()=>undefined);
        signal?.throwIfAborted();
        if (!nativeDesktop) {
          // DSH Desktop may just be starting. Wait a few minutes so the session can still be grouped under the project;
          // only then fall back to a Perpetua worktree, which DSH Desktop shows outside the project group.
          const since=this.dshDesktopMissing.get(job.report_id) ?? this.now();
          this.dshDesktopMissing.set(job.report_id,since);
          if (this.now()-since<(this.config.dshDesktopWaitMs ?? 3*60_000))
            throw new DepartmentUnavailable('dsh_desktop_unavailable',this.now()+15_000,'等待 DSH 桌面版启动');
        }
        this.dshDesktopMissing.delete(job.report_id);
        if (nativeDesktop) {
          scope.dshOwnsWorktree=true;
          this.db.prepare('UPDATE engineering_delivery SET goal=? WHERE owner_id=? AND report_id=?')
            .run(JSON.stringify(scope),this.owner,job.report_id);
          job.goal=JSON.stringify(scope);
        }
      }
      // Isolation not owned by DSH Desktop: Perpetua allocates the ticket worktree before the agent starts, so the session
      // runs inside it from its first turn, resumes there, never touches the project checkout, and the worktree is
      // cleaned after close like any ticket worktree.
      if (!recovering && !job.worktree && job.attempt_count===0 && scope.agentCheckout==='required' && !scope.dshOwnsWorktree
        && scope.baseCommit) {
        delete scope.agentCheckout;
        if (job.ticket_key) {
          scope.ticketWorkspace=true;
          scope.branch=job.ticket_key+slug(scope.goal);
        }
        job.goal=JSON.stringify(scope);
        this.db.prepare('UPDATE engineering_delivery SET goal=? WHERE owner_id=? AND report_id=?').run(job.goal,this.owner,job.report_id);
      }
      if (scope.checkout) workspace = await prepareWorktree(root,
        this.config.workspaces?.resolveProjectPath(job.project_id,scope.checkout) ?? scope.checkout, '', false);
      // An older ticket whose worktree beside the database was removed comes back in the project's own worktree folder.
      if (scope.dshOwnsWorktree) {
        if (job.worktree) {
          // The original DSH session owns restoration. A missing worktree is never silently replaced with a new one.
          workspace=await prepareWorktree(root,job.worktree,'',false);
        }
      } else if (scope.agentCheckout) {
        if (job.worktree) workspace=await prepareWorktree(root,job.worktree,'',false);
      } else if (scope.ticketWorkspace || (scope.baseCommit && job.worktree_removed_at && job.ticket_key)) {
        if (!job.ticket_key) throw new Error('工单工作区缺少编号');
        const canonicalRoot = realpathSync(root);
        if (!scope.baseCommit) throw new Error('工单工作区缺少起点提交');
        if (job.worktree && !job.worktree_removed_at) {
          const recorded = this.config.workspaces?.resolveProjectPath(job.project_id,job.worktree) ?? job.worktree;
          if (recorded !== ticketWorktreePath(canonicalRoot,job.ticket_key)) throw new Error('工单工作区与项目登记路径不一致');
        }
        // A worktree removed after the ticket closed comes back for a reopened ticket, from its branch or today's default branch.
        const removed = Boolean(job.worktree_removed_at);
        const setup=async()=>{
          const base = removed ? (await freshDefaultBranch(canonicalRoot))?.commit ?? scope.baseCommit! : scope.baseCommit!;
          return prepareTicketWorkspace(canonicalRoot, job.ticket_key!, base,
            (job.attempt_count === 0 && !recovering) || removed, (removed ? job.worktree_branch : null) ?? scope.branch,
            removed ? job.worktree_head ?? undefined : undefined,
            Boolean(removed && job.worktree_branch && job.worktree_branch!==scope.branch));
        };
        // Allocation may write Git refs before the eventual native session acquires its own resource guard.
        workspace = (job.attempt_count === 0 && !recovering) || removed
          ? await this.withWorktreeLayout(canonicalRoot,job,setup) : await setup();
        if (job.worktree !== workspace || removed) {
          this.db.prepare('UPDATE engineering_delivery SET worktree=?,worktree_removed_at=NULL,worktree_kept=NULL WHERE owner_id=? AND report_id=?')
            .run(workspace,this.owner,job.report_id);
          job.worktree = workspace;
          job.worktree_removed_at = null;
        }
      } else if (scope.baseCommit) {
        const existingWorktree=job.worktree;
        if (!job.worktree) {
          const database = String(this.db.prepare('PRAGMA database_list').get()?.file || '');
          if (!database) throw new Error('独立工作区需要持久数据库');
          job.worktree = join(database + '.worktrees',job.report_id);
          this.db.prepare('UPDATE engineering_delivery SET worktree=? WHERE owner_id=? AND report_id=?').run(job.worktree,this.owner,job.report_id);
        }
        const worktree=existingWorktree && this.config.workspaces
          ? this.config.workspaces.resolveProjectPath(job.project_id,existingWorktree) : job.worktree;
        const setup=()=>prepareWorktree(workspace,worktree,scope.baseCommit!,job.attempt_count===0,scope.branch);
        workspace = job.attempt_count===0 ? await this.withWorktreeLayout(root,job,setup) : await setup();
      }
      if (recovering && await this.recoverTaskSession(job, scope, workspace, signal,manualDshRecheck)) return true;
      if (manualDshRecheck) return false; // A read-only probe is never permission to launch or retry work.
      if (recovering && !job.exit_confirmed && (job.worktree || this.config.workspaces)) {
        if (!job.worker_pid) {
          this.finish(job,'unknown_start','启动回执缺失。请在执行主机确认 worker 已停止，再核对原工作区。', 'system');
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
      if (recovering && (job.worktree || this.config.workspaces)) {
        this.db.prepare('UPDATE engineering_delivery SET exit_confirmed=1,checkout=? WHERE owner_id=? AND report_id=?')
          .run(await checkoutReference(workspace),this.owner,job.report_id);
      }
      if (recovering) {
        if (scope.dshOwnsWorktree && !job.worktree) {
          this.finish(job,'blocked','未核实到 DSH 工作树，未检查项目主目录。','system');
          return true;
        }
        // The agent may or may not have finished; check what is there instead of asking it again.
        this.reconcileStoppedSessions(job);
        await this.recordArtifact(job,scope,workspace);
        throw new Error(`「${scope.goal}」的 agent 调用被中断，不知道做到哪一步，没有自动重试。先看一眼项目目录。`);
      }
      // One agent call per delivery. Continuing the work is a new delivery that resumes the session.
      if (job.attempt_count >= job.attempt) throw new Error('这份工单已经调用过 agent，不再重复调用');
      const employee = savedEmployee ? { ...savedEmployee,memories:this.team.memories.recall(savedEmployee.id,job.project_id) } : null;
      if (employee && !job.employee_snapshot) {
        this.db.prepare('UPDATE engineering_delivery SET employee_snapshot=? WHERE owner_id=? AND report_id=?')
          .run(JSON.stringify(employee),this.owner,job.report_id);
      }
      const workspaces = await this.config.discover?.() ?? [];
      signal?.throwIfAborted();
      this.eligible(job);
      const sessions = workspaces.find(item => resolve(item.workspace) === resolve(scope.checkout ? root : workspace))?.sessions ?? [];
      // A revision continues in the session the last attempt ended in, so the agent keeps its own context.
      const revision = this.revision(job);
      const revisionSession = revision?.sessionId && revision.tool ? { tool: revision.tool, sessionId: revision.sessionId } : null;
      let selection: Continuation = revisionSession
        ? { mode: 'resume', tool: revisionSession.tool, sessionId: revisionSession.sessionId, lastActiveAt: null, reason: 'employee_task_session' }
        : requested
        ? requestedSelection(requested, sessions)
        : continuation(sessions, this.governance.sessionPins(this.owner).find(pin => pin.projectId === job.project_id),
          this.governance.workspaceSettings(this.owner).sessionReuseMaxAgeMs, this.now());
      if (this.config.workspaces && requested?.mode!=='resume' && !revisionSession) {
        // Directory discovery is not an employee/task ownership claim. The registry may resume this task below.
        selection={mode:'new',reason:'employee_task_context',lastActiveAt:null};
      }
      let sessionCwd: string | undefined;
      if (!requested && !revisionSession && selection.mode === 'resume' && (job.requested_runtime || (preferred && preferred !== selection.tool))) {
        selection = { mode: 'new', reason: 'employee_runtime_selected', lastActiveAt: selection.lastActiveAt };
      }
      if (selection.mode === 'resume') {
        const chosen = selection;
        sessionCwd = sessionDirectory(sessions.find(item => item.tool === chosen.tool && item.sessionId === chosen.sessionId)?.path, workspace);
        if (!revisionSession && !scope.ticketWorkspace && sessionDirectory(sessionCwd, join(root, ticketWorktreeDirectory))) sessionCwd = undefined;
        // The job's own session keeps the directory it ran in; without a record of one it ran in the workspace.
        if (!sessionCwd && revisionSession) sessionCwd = sessionDirectory(this.config.workspaces?.sessions({ taskRef: this.taskRef(job) })
          .find(item => item.nativeSessionId === chosen.sessionId && item.backend === chosen.tool)?.cwd, scope.agentCheckout ? root : workspace);
        // A session from a linked worktree or another checkout would edit files outside this workspace; a new
        // session in the workspace receives the project context instead.
        if (!sessionCwd && !revisionSession) selection = { mode: 'new', reason: 'session_outside_workspace', lastActiveAt: chosen.lastActiveAt,
          ...(chosen.missingPin ? { missingPin: chosen.missingPin } : {}) };
      }
      const agent = selection.mode === 'resume'
        ? this.config.agentFor?.(selection.tool) ?? (fallback?.kind === selection.tool ? fallback : undefined) : fallback;
      if (!agent || (selection.mode === 'resume' && agent.kind !== selection.tool))
        throw new Error('所选工程会话的 Agent 在本机不可用；未改用其他工具或启动替代调用');
      declaredAgent=agent.kind;
      const sessionId = selection.mode === 'resume' ? selection.sessionId : null;
      const nativeDsh=scope.dshOwnsWorktree && agent.kind==='dsh';
      if (scope.dshOwnsWorktree && !job.worktree && !nativeDsh) {
        throw new Error('原 DSH 工作树还未核实，暂不能在主目录启动另一个 Agent');
      }
      if (nativeDsh && job.worktree && sessionId===null) {
        throw new Error('请续接拥有工作树的原 DSH 会话，未另开工作树');
      }
      if (sessionId !== null && !validSessionId(sessionId)) throw new Error('工程会话 ID 无效');
      // Worktrees present before the turn, to tell one the agent created without reporting it.
      const treesBefore = scope.agentCheckout==='optional' && !nativeDsh ? await linkedWorktrees(root) : undefined;
      const stopped = new AbortController();
      const executionSignal = signal ? AbortSignal.any([signal, stopped.signal]) : stopped.signal;
      let watcher: ReturnType<typeof setInterval> | undefined;
      let reply: EngineeringReply | undefined;
      const replayed = Symbol('engineering result replayed');
      const attempt = job.attempt_count + 1;
      let context!: AttemptContext;
      let tracked: TrackedEngineeringTurn | undefined;
      let claim: ReturnType<WorkspaceRegistry['prepareLaunch']> | undefined;
      let actualSessionId: string | null = null;
      let added: string[] = [];
      const prepareLaunch = async () => {
        executionSignal.throwIfAborted();
        this.eligible(job);
        // Quota admission may have awaited a provider while the Owner withdrew memory. Preserve the
        // accepted role/instructions, but refresh advisory memory at the actual execution boundary.
        context=await engineeringContext(this.db,this.owner,job.project_id,workspace,selection,agent.kind,
          this.previous(job),this.now(),executionSignal,employee);
        // Explicit main checkout has no scope.baseCommit (that field selects worktree placement).
        // Pin the actual checkout separately in the attempt context before calling the runtime.
        const baseline=!nativeDsh ? await engineeringWorktreeBaseline(sessionCwd ?? workspace).catch(()=>undefined) : undefined;
        if (baseline) context.worktreeBaseline=baseline;
        executionSignal.throwIfAborted();
        this.eligible(job);
        if (employee) employee.memories=this.team.memories.recall(employee.id,job.project_id);
        context.employee=employee;
        tracked=this.prepareTaskSession(job,scope,agent,nativeDsh ? root : sessionCwd ?? workspace,context,sessionId,attempt,Boolean(revisionSession));
        if (tracked?.replayed!==undefined) {
          reply={text:tracked.replayed,sessionId:tracked.session.nativeSessionId};
          throw replayed; // Do not allocate a second cost receipt for an already finished call.
        }
        actualSessionId=tracked?tracked.session.nativeSessionId:sessionId;
        if (tracked) {
          claim=this.config.workspaces!.prepareLaunch(tracked.session.sessionRef,tracked.operationId);
          context.session=actualSessionId ? {mode:'resume',tool:agent.kind,sessionId:actualSessionId,lastActiveAt:tracked.session.updatedAt,
            reason:'employee_task_session',agent:agent.kind} : {mode:'new',reason:'employee_task_context',lastActiveAt:null,agent:agent.kind};
          const {digest:_old,...snapshot}=context;
          context.digest=createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
        }
      };
      const commitLaunch = (callId: string) => {
        executionSignal.throwIfAborted();
        this.eligible(job);
        const updateDomain = () => {
          const changed = this.db.prepare(`UPDATE engineering_delivery SET state='running',attempt_count=?,retry_at=NULL,wait_reason=NULL,exit_confirmed=0,worker_pid=NULL,actual_runtime=NULL,checkout=NULL
            WHERE owner_id=? AND report_id=? AND attempt_count=? AND state IN ('queued','awaiting_resource')`)
            .run(attempt, this.owner, job.report_id, job.attempt_count);
          if (!changed.changes) throw new Error('本次工程交付已被其他执行占用');
          // Words he added while this attempt waited go into it. They stay listed until it hands back for a look.
          added = this.pendingNotes(this.db.prepare('SELECT pending_notes FROM engineering_delivery WHERE owner_id=? AND report_id=?')
            .get(this.owner, job.report_id) as Pick<Job, 'pending_notes'>);
          if (employee && job.accepted_at === null) {
            const receipt = this.governance.reportFromDepartment(this.owner, { reportId: 'accepted-' + job.report_id,
              projectId: job.project_id, department: 'engineering', kind: 'accepted', factKey: 'accepted-' + job.report_id,
              causationId: job.report_id, evidenceRefs: [job.report_id], createdAt: this.now(), urgency: 'digest',
              summary: headline(employee.name + '已接单「' + scope.goal + '」，等待执行器开工。') });
            if (receipt.status === 'denied') throw new Error(receipt.reason);
            this.db.prepare('UPDATE engineering_delivery SET accepted_at=? WHERE owner_id=? AND report_id=?')
              .run(this.now(), this.owner, job.report_id);
          }
          this.db.prepare(`INSERT INTO engineering_delivery_attempts
            (owner_id,report_id,attempt,agent,session_id,context,state,started_at,employee_snapshot,owner_notes) VALUES (?,?,?,?,?,?,'running',?,?,?)`)
            .run(this.owner, job.report_id, attempt, agent.kind, actualSessionId, JSON.stringify(context), this.now(), employee && JSON.stringify(employee),
              added.length ? JSON.stringify(added) : null);
        };
        if (claim) {
          const launch=claim(callId,updateDomain);
          if (launch.status==='waiting' || launch.status==='denied' && executionAdmissionWaits(launch.reason)) {
            if (launch.reason==='execution_slot_busy') slotDenialGeneration=localSlotReleaseGeneration(this.db,this.owner);
            throw new DepartmentUnavailable(launch.reason,this.now()+5_000);
          }
          if (launch.status!=='ready') throw new Error('工程执行尚不能启动：'+(launch.status==='replayed'?'already_recorded':launch.reason));
        } else updateDomain();
      };
      try {
        reply = await departmentCall(this.db, this.owner, job.project_id, 'engineering', agent.kind, this.checkQuota, async record => {
          job.attempt_count = attempt;
          invoked = true;
          watcher = setInterval(() => {
            try { this.eligible(job, 'execution'); } catch (error) { stopped.abort(error); }
          }, 100);
          // The employee's role and applicable memories are already part of the context notes.
          const resumedOwnSession = revisionSession !== null && actualSessionId === revisionSession.sessionId;
          const prompt = deliveryPrompt(scope, { ...context, employee: employee ?? context.employee },
            revision ? { note: revision.note, from: revision.from, ...(resumedOwnSession || !revision.previous ? {} : { previous: revision.previous }) } : undefined,
            added, job.ticket_key ?? undefined);
          const result=await this.invokeTaskSession(job,agent,workspace,prompt,executionSignal,record,{sessionId:actualSessionId,cwd:sessionCwd,context,
            projectDirectory: root, title: job.ticket_key ?? undefined,
            ...(nativeDsh ? {cwd:root, nativeDshWorktree:{base:scope.baseCommit!,expectedPath:job.worktree ?? undefined,
              desktop:nativeDesktop,record:async tree=>{workspace=await this.recordDshCheckout(job,scope,root,tree);}}} : {}),
            started: pid => this.governance.departmentTransaction(()=>{
              if (tracked && this.config.workspaces?.recordNativeActivity(tracked.session.sessionRef,tracked.operationId,pid)!==true) return;
              const started=this.db.prepare(`UPDATE engineering_delivery SET actual_runtime=?,worker_pid=? WHERE owner_id=? AND report_id=?
                AND attempt=? AND attempt_count=? AND state='running' AND actual_runtime IS NULL`)
                .run(agent.kind,pid??null,this.owner,job.report_id,job.attempt,attempt).changes;
              if (started && job.ticket_key) this.timeline.record({ticketKey:job.ticket_key,from:'todo',to:'in_progress',
                actor:'employee',reason:'第 '+attempt+' 轮开始'+(added.length?'；老板追加：'+added.join('；'):''),
                reportId:job.report_id,attempt});
            }),
            recordSession: actual => {
              if (validSessionId(actual)) this.db.prepare(`UPDATE engineering_delivery_attempts SET resulting_session_id=?
                WHERE owner_id=? AND report_id=? AND attempt=?`).run(actual, this.owner, job.report_id, attempt);
            } },tracked);
          if (agent.kind!=='dsh') localExited=true;
          return result;
        }, this.now, executionSignal, commitLaunch, prepareLaunch);
      } catch (error) {
        if (error!==replayed) throw error;
      } finally { if (watcher) clearInterval(watcher); }
      this.eligible(job, 'execution');
      signal?.throwIfAborted();
      if (executionAttempt(this.db,this.owner,`engineering:${job.report_id}:${job.attempt_count}`)?.revoked_at!=null) {
        this.finish(job,'blocked','旧执行已撤销，收回的回执只用于确认停止，不采纳交付。','system');
        return true;
      }
      let said = typeof reply === 'string' ? reply : reply?.text;
      let unverifiedCheckout: string | undefined;
      if (scope.agentCheckout && !nativeDsh && said!==undefined) {
        const reported=await this.readAgentCheckout(job,scope,root,workspace,said,treesBefore);
        workspace=reported.workspace;
        said=reported.text;
        unverifiedCheckout=reported.reason;
      }
      const resultingSessionId = typeof reply === 'object' && validSessionId(reply.sessionId) ? reply.sessionId : null;
      this.db.prepare(`UPDATE engineering_delivery_attempts SET resulting_session_id=coalesce(?,resulting_session_id),state=?,finished_at=?
        WHERE owner_id=? AND report_id=? AND attempt=?`).run(resultingSessionId, reply === undefined ? 'unknown' : 'done', this.now(), this.owner, job.report_id, job.attempt_count);
      if (unverifiedCheckout) {
        this.db.prepare('UPDATE engineering_delivery SET exit_confirmed=1 WHERE owner_id=? AND report_id=?')
          .run(this.owner,job.report_id);
        this.finish(job,'blocked',unverifiedCheckout+'\n'+(said ?? ''),'system');
        return true;
      }
      if (employee && reply !== undefined) {
        const checkout = await checkoutReference(workspace);
        this.db.prepare("UPDATE engineering_delivery SET exit_confirmed=1,checkout=? WHERE owner_id=? AND report_id=? AND attempt=?")
          .run(checkout, this.owner, job.report_id, job.attempt);
      }
      await this.accept(job, scope, workspace, reply === undefined ? undefined : said ?? '');
    } catch (error) {
      if (signal?.aborted) {
        const neverInvoked=!invoked&&!priorExitUnconfirmed&&(job.attempt_count===0||job.attempt_count<job.attempt);
        const exited=localExited||(declaredAgent!=='dsh'&&processExited(error));
        if (neverInvoked || exited) this.confirmLocalCancellation(job,neverInvoked?'派单已取消，尚未登记启动':'本地 worker 已确认退出');
        this.settleAbortedExecution(job,neverInvoked||exited);
        return true;
      }
      if (invoked && !processExited(error)) {
        const session = this.config.workspaces?.sessionForOperation(`engineering:${job.report_id}:${job.attempt_count}`);
        const running = this.db.prepare("SELECT worker_pid FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=? AND state='running'")
          .get(this.owner, job.report_id, job.attempt);
        if (running && !running.worker_pid && session?.backend === 'dsh' && session.nativeSessionId) {
          this.db.prepare("UPDATE engineering_delivery SET state='awaiting_worker',retry_at=?,wait_reason='dsh_status_unavailable' WHERE owner_id=? AND report_id=?")
            .run(this.now() + 5_000, this.owner, job.report_id);
          return true;
        }
      }
      if (!invoked && isDepartmentUnavailable(error)) {
        try {
          this.eligible(job);
          const now=this.now();
          // The failed admission rolled back before this async catch. If a real
          // slot release committed in between, don't miss it by parking after
          // its wake was already observed. The next claim still runs the gate.
          const latestRelease=error.reason==='execution_slot_busy' ? localSlotReleaseGeneration(this.db,this.owner) : undefined;
          const released=slotDenialGeneration!==undefined && latestRelease!==undefined && latestRelease!==slotDenialGeneration;
          this.db.prepare("UPDATE engineering_delivery SET state='awaiting_resource',retry_at=?,wait_reason=? WHERE owner_id=? AND report_id=?")
            .run(released ? now : Math.max(now + 1000, error.retryAt), error.reason, this.owner, job.report_id);
        } catch (changed) { this.finish(job, 'blocked', String((changed as Error).message ?? changed).slice(0, 650), 'system'); }
      } else {
        if (invoked) this.db.prepare(`UPDATE engineering_delivery_attempts SET state='unknown',finished_at=?
          WHERE owner_id=? AND report_id=? AND attempt=? AND state='running'`)
          .run(this.now(), this.owner, job.report_id, job.attempt_count);
        this.finish(job, 'blocked', String((error as Error).message ?? error).slice(0, 650), 'system');
      }
    } finally {
      this.active.delete(job.report_id);
      this.controllers.delete(job.report_id);
      // If this cannot go on now, the job stays In Review with his words listed; his next revise takes them along.
      try { this.continueWithPendingNotes(job.report_id); } catch { /* relayed as In Review */ }
      // Its PRs may all have merged while it ran. Whether the ticket closes is decided at the next PR observation, which
      // the hand-back brings forward, so a PR opened in this attempt is seen before anything closes.
    }
    return true;
  }

  /** Every department's tickets for the 工单 board; drafts and ideas bring the statuses their own flows give them. */
  board(sources: Parameters<typeof ticketBoard>[2], allClosed = false) {
    return ticketBoard(this.db, this.owner, sources, this.now(), allClosed);
  }

  ticketHistory(sources: Parameters<typeof ticketHistory>[2], filters: Parameters<typeof ticketHistory>[4],
    after?: Parameters<typeof ticketHistory>[5]) {
    return ticketHistory(this.db, this.owner, sources, this.now(), filters, after);
  }

  /** One ticket for its page: the work's current record, its PRs and a timeline of what was asked, each round and how it closed. */
  ticketDetail(key: string) {
    const ticket = this.tickets.get(key);
    if (!ticket) return undefined;
    // A draft's or an exploration's ticket is shown on its own page; this says where that is.
    if (ticket.recordKind !== 'engineering') {
      const idea = ticket.recordKind === 'exploration'
        ? this.db.prepare('SELECT idea_id FROM idea_explorations WHERE owner_id=? AND id=?').get(this.owner, ticket.recordId) : undefined;
      return { key, recordKind: ticket.recordKind, recordId: ticket.recordId, projectId: ticket.projectId, title: ticket.title,
        ideaId: idea ? String(idea.idea_id) : null };
    }
    const job = this.db.prepare('SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=?').get(this.owner, ticket.recordId) as Job | undefined;
    if (!job) return undefined;
    const item = this.overview(job.project_id, job.report_id)[0]!;
    const scope = parseScope(job.goal);
    type Event = { at: number; kind: string; text: string;
      attempt?: number; agent?: string | null; finishedAt?: number | null; state?: string;
      from?: string | null; to?: string | null; actor?: string; reason?: string; prNumber?: number | null;
      historyMissing?: boolean; statusEventId?: number };
    const events: Event[] = [{ at: ticket.createdAt, kind: 'request', text: scope.goal }];
    const history = this.db.prepare(`SELECT attempt,runtime,detail,evidence,finished_at FROM engineering_attempt_history
      WHERE owner_id=? AND report_id=? ORDER BY attempt`).all(this.owner, job.report_id);
    const starts = this.db.prepare(`SELECT d.*,a.operation_id AS managed_operation,a.state AS managed_state,a.updated_at AS settled_at,
      ${confirmedNativeActivitySql('d.owner_id','a.operation_id')} AS native_started_at
      FROM engineering_delivery_attempts d LEFT JOIN execution_attempts a ON a.owner_id=d.owner_id
        AND a.operation_id='engineering:'||d.report_id||':'||d.attempt
      WHERE d.owner_id=? AND d.report_id=? ORDER BY d.attempt`).all(this.owner, job.report_id);
    for (const start of starts) {
      if (start.managed_operation && start.native_started_at===null) {
        // Preserve positively verified old work without inventing when it began. Domain reports
        // (including a PR close) do not by themselves establish native execution.
        if (start.managed_state==='completed') events.push({at:Number(start.settled_at),kind:'backfill',
          text:'第 '+start.attempt+' 轮有已核实的执行结果；实际开工时间未记录',attempt:Number(start.attempt),
          agent:String(start.agent),historyMissing:true});
        continue;
      }
      const added = this.pendingNotes({ pending_notes: start.owner_notes as string | null });
      events.push({ at: Number(start.native_started_at??start.started_at), kind: 'start', text: added.length ? '老板后来又说：' + added.join('；') : '',
        attempt: Number(start.attempt), agent: String(start.agent), finishedAt: start.finished_at === null ? null : Number(start.finished_at), state: String(start.state) });
    }
    for (const prior of history) {
      if (prior.detail) events.push({ at: Number(prior.finished_at ?? 0), kind: 'handback', text: String(prior.detail),
        attempt: Number(prior.attempt), agent: prior.runtime as string | null });
    }
    if (job.detail && ['in_review', 'blocked', 'done', 'unknown_start'].includes(job.state))
      events.push({ at: Number(job.finished_at ?? this.now()), kind: 'handback', text: job.detail, attempt: job.attempt, agent: job.requested_runtime });
    const pulls = this.db.prepare(`SELECT number,observed_state,merged_at,observed_at,generation FROM ticket_pull_requests
      WHERE owner_id=? AND ticket_key=? AND excluded_at IS NULL`).all(this.owner, key);
    for (const pull of pulls) {
      if (pull.observed_state === 'merged') events.push({ at: Number(pull.merged_at ?? pull.observed_at), kind: 'pull_request', text: `PR #${pull.number} 已合并` });
      if (pull.observed_state === 'closed') events.push({ at: Number(pull.observed_at), kind: 'pull_request', text: `PR #${pull.number} 关了没合并` });
    }

    // The stored status stream is the account of how the ticket moved. A start or a hand-back is already the event
    // that made the change, so the status is attached to it instead of appearing as a second line for the same moment.
    const statusTimeline = this.timeline.list(key);
    const used = new Set<number>();
    // A start or hand-back of a known attempt pairs with that attempt's own status event, whatever its clock says: closing
    // a ticket rewrites finished_at, so a time window would pair the hand-back with the wrong row. Only the employee's or
    // the system's own transition can be a hand-back; his closing stays its own line.
    const findStatus = (attempt: number | undefined, targets: string[], at: number, window = 5_000) => statusTimeline.find(status =>
      !used.has(status.id) && status.kind === 'status' && status.to !== null && targets.includes(status.to) && status.actor !== 'owner'
      && (attempt !== undefined && status.attempt === attempt ? true
        : (attempt === undefined || status.attempt === null) && Math.abs(status.at - at) <= window));
    for (const event of events.filter(item => item.kind === 'start')) {
      const status = findStatus(event.attempt, ['in_progress'], event.at);
      if (!status) continue;
      used.add(status.id);
      Object.assign(event, { from: status.from, to: status.to, actor: status.actor, reason: status.reason, statusEventId: status.id });
    }
    for (const event of events.filter(item => item.kind === 'handback')) {
      const status = findStatus(event.attempt, ['in_review', 'blocked'], event.at)
        ?? (job.closed_by === 'pull_request' ? undefined : findStatus(event.attempt, ['done'], event.at));
      if (!status) continue;
      used.add(status.id);
      Object.assign(event, { at: status.at, from: status.from, to: status.to, actor: status.actor, reason: status.reason, statusEventId: status.id });
    }
    // Older rows have their closing in the job; show it only when the timeline has no recorded closing.
    const hasClosing = statusTimeline.some(status => !used.has(status.id) && (status.to === 'done' || status.to === 'cancelled'));
    if (job.state === 'done' && !hasClosing) events.push({ at: Number(job.finished_at ?? this.now()) + 3, kind: 'closed',
      text: job.closed_by === 'pull_request' ? 'PR 合并，自动收尾' : '老板说可以了，收尾' });
    if (job.state === 'cancelled' && !hasClosing) events.push({ at: Number(job.finished_at ?? job.cancel_requested_at ?? this.now()) + 3, kind: 'closed', text: '不做了' });
    for (const status of statusTimeline) {
      if (used.has(status.id)) continue;
      events.push({ at: status.at, kind: status.kind, text: status.reason ?? '', attempt: status.attempt ?? undefined,
        from: status.from, to: status.to, actor: status.actor, reason: status.reason ?? undefined,
        prNumber: status.prNumber, historyMissing: status.historyMissing, statusEventId: status.id });
    }
    // Stored events have an id; a computed start/hand-back uses the id of the status it carries, so events at the
    // same clock tick still read in the order they happened. The first request stays first, PR rows follow.
    const sequence = (event: Event) => event.statusEventId ?? (event.kind === 'request' ? -1
      : event.kind === 'pull_request' ? 1_000_000_000 : 900_000_000);
    events.sort((a, b) => a.at - b.at || sequence(a) - sequence(b));
    const taskRef = this.taskRef(job);
    const sessions = this.sessionSummaries(job.project_id, job);
    const receiptTarget=this.dshReceiptTarget(job);
    const receiptCheck=receiptTarget ? dshReceiptCheckStatus(this.db,this.owner,receiptTarget)??null : null;
    return { ...item, receiptCheck, key, title: ticket.title, generation: ticket.generation, keepOpen: ticket.keepOpen, createdAt: ticket.createdAt,
      branch: scope.branch ?? null, worktree: job.worktree, pendingNoteTexts: this.pendingNotes(job), taskRef,
      sessions, worktreeRemovedAt: job.worktree_removed_at ?? null, worktreeKept: job.worktree_kept ?? null,
      closedBy: job.closed_by ?? null, finishedAt: job.finished_at ?? null, events, statusTimeline };
  }

  /** The project page's account of its engineering work: every agent session the tickets ran, wherever it ran, and the
   * ticket worktrees still on disk with why each one is there. Native conversations stay with each tool. */
  projectSessions(projectId: string) {
    const project = this.db.prepare('SELECT workspace FROM projects WHERE owner_id=? AND id=?').get(this.owner, projectId);
    if (!project) return;
    const worktrees = this.db.prepare(`SELECT ticket_key,worktree,state,worktree_kept FROM engineering_delivery
      WHERE owner_id=? AND project_id=? AND worktree IS NOT NULL AND worktree_removed_at IS NULL ORDER BY rowid DESC`)
      .all(this.owner, projectId).map(row => ({ ticketKey: row.ticket_key === null ? null : String(row.ticket_key),
        path: String(row.worktree), status: ['done', 'cancelled'].includes(String(row.state)) ? 'kept' as const : 'in_use' as const,
        reason: row.worktree_kept === null ? null : String(row.worktree_kept) }));
    return { workspace: String(project.workspace), sessions: this.sessionSummaries(projectId), worktrees };
  }

  private sessionSummaries(projectId: string, job?: Job) {
    const taskRef = job && this.taskRef(job);
    const indexed = this.config.workspaces?.sessions({ ...(taskRef ? { taskRef } : {}), projectId }) ?? [];
    const starts = this.db.prepare(`SELECT a.attempt,a.report_id,a.agent,a.started_at,a.state,a.session_id,a.resulting_session_id,a.context,
        j.ticket_key,j.worktree,(coalesce(json_extract(j.goal,'$.dshOwnsWorktree'),0) OR json_extract(j.goal,'$.agentCheckout') IS NOT NULL) AS agent_worktree FROM engineering_delivery_attempts a JOIN engineering_delivery j ON j.owner_id=a.owner_id AND j.report_id=a.report_id
      WHERE a.owner_id=? AND j.project_id=?${job ? ' AND a.report_id=?' : ''} ORDER BY a.started_at,a.attempt`)
      .all(this.owner, projectId, ...(job ? [job.report_id] : []));
    type Summary = { backend: string; ticketKey: string | null; nativeSessionId: string | null; cwd: string | null;
      state: string; startedAt: number | null };
    const sessions = new Map<string, Summary>();
    const indexedAttempts = new Set<string>(), indexedSessions = new Set<string>();
    const agentCheckouts=new Map(starts.flatMap(start=>start.agent_worktree && start.worktree
      ? [[JSON.stringify([start.ticket_key,start.agent,start.resulting_session_id ?? start.session_id]),String(start.worktree)] as const] : []));
    for (const session of indexed) {
      if (session.backend === 'tool') continue;
      for (const use of session.uses) indexedAttempts.add(use.operationId);
      const ticketKey = session.taskRef?.startsWith('ticket:') ? session.taskRef.slice(7) : null;
      const ref = session.nativeSessionId ? JSON.stringify([ticketKey, session.backend, session.nativeSessionId]) : 'registry:' + session.sessionRef;
      indexedSessions.add(ref);
      sessions.set(ref, { backend: session.backend, ticketKey, nativeSessionId: session.nativeSessionId, cwd: agentCheckouts.get(ref) ?? session.cwd,
        state: session.state, startedAt: session.uses.find(use => use.launchedAt !== null)?.launchedAt ?? null });
    }
    // Old executions keep their own session IDs and times even without a registry entry.
    for (const start of starts) {
      if (indexedAttempts.has(`engineering:${start.report_id}:${start.attempt}`)) continue;
      const backend = String(start.agent), nativeSessionId = (start.resulting_session_id ?? start.session_id) as string | null;
      const ticketKey = start.ticket_key === null ? null : String(start.ticket_key), startedAt = Number(start.started_at);
      const ref = nativeSessionId ? JSON.stringify([ticketKey, backend, nativeSessionId]) : 'attempt:' + start.report_id + ':' + start.attempt;
      const known = sessions.get(ref);
      if (known && indexedSessions.has(ref)) { known.startedAt = Math.min(known.startedAt ?? startedAt, startedAt); continue; }
      let cwd: string | null = null;
      try {
        const context = JSON.parse(String(start.context));
        // An older resume could start in a subdirectory the attempt did not record.
        if (context?.session?.mode === 'new' && typeof context.project?.workspace === 'string') cwd = context.project.workspace;
      } catch { /* An unrecorded cwd stays unknown. */ }
      sessions.set(ref, { backend, ticketKey, nativeSessionId, cwd: agentCheckouts.get(ref) ?? known?.cwd ?? cwd, state: String(start.state),
        startedAt: known?.startedAt ?? startedAt });
    }
    return [...sessions.values()].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  }

  overview(projectId?: string, reportId?: string) {
    const rows = this.db.prepare(`WITH matching AS (
        SELECT rowid,* FROM engineering_delivery WHERE owner_id=?${projectId ? ' AND project_id=?' : ''}${reportId ? ' AND report_id=?' : ''}
      ), history AS (
        SELECT * FROM matching WHERE state IN ('done','cancelled') ORDER BY rowid DESC LIMIT 50
      )
      SELECT * FROM matching WHERE state NOT IN ('done','cancelled')
      UNION ALL SELECT * FROM history ORDER BY rowid DESC`).all(this.owner, ...(projectId ? [projectId] : []),
        ...(reportId ? [reportId] : [])) as unknown as Job[];
    return rows.map(job => {
      const last = this.db.prepare(`SELECT d.*,a.operation_id AS managed_operation,a.state AS native_state,
        ${confirmedNativeActivitySql('d.owner_id','a.operation_id')} AS native_started_at
        FROM engineering_delivery_attempts d LEFT JOIN execution_attempts a ON a.owner_id=d.owner_id
          AND a.operation_id='engineering:'||d.report_id||':'||d.attempt
        WHERE d.owner_id=? AND d.report_id=? ORDER BY d.attempt DESC LIMIT 1`).get(this.owner,job.report_id);
      const startPending=!!(job.state==='running' && !job.actual_runtime && !job.worker_pid
        && last?.attempt===job.attempt_count && ['launch_committed','running'].includes(String(last.native_state)));
      const scope = parseScope(job.goal);
      const dependencies = engineeringEditorialDependencies(this.db, this.owner, job.report_id);
      const pendingDependency = dependencies.find(item => item.cancellationState === 'draining' || item.cancellationState === 'unknown'
        || (item.cancellationState !== 'cancelled' && item.state !== 'complete'));
      const overallState = job.state !== 'done' ? job.state : pendingDependency ? 'waiting_dependency'
        : scope.editorial && !dependencies.length ? 'waiting_handoff' : 'done';
      return { reportId: job.report_id, ticketKey: job.ticket_key, projectId: job.project_id, goal: scope.goal, state: job.state,
        ...engineeringIssueStatus(job.state,job.wait_reason,startPending),attempts:job.attempt_count,
        attempt:job.attempt,leadEmployeeId:job.employee_id,teamId:job.team_id,
        artifactDigest:job.artifact_digest,changedFiles:changedFiles(job.artifact_summary),cancelRequestedAt:job.cancel_requested_at,
        correlationId:job.correlation_id,parentRequestId:job.parent_request_id,overallState,dependencies,
        retryAt: job.retry_at, waitReason: job.wait_reason, detail: job.detail, pendingNotes: this.pendingNotes(job).length,
        finishedAt: job.finished_at ?? null, pullRequests: job.ticket_key ? this.pullRequests(job.ticket_key).filter(pull => pull.current) : [],
        lastAttempt: last ? { attempt: Number(last.attempt), agent: String(last.agent), sessionId: last.session_id,
          resultingSessionId: last.resulting_session_id, context: JSON.parse(String(last.context)),state:startPending?'launch_committed':last.state,
          employee: last.employee_snapshot ? JSON.parse(String(last.employee_snapshot)) : null,
          startedAt:last.managed_operation?last.native_started_at:last.started_at,
          ...(last.managed_operation?{admittedAt:last.started_at}:{}),finishedAt:last.finished_at } : null };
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

function cost(_scope: Scope) { return '一次 agent 调用'; }

function plan(scope: Scope) {
  return (scope.agentCheckout==='optional' ? '由 Agent 判断是否开工作树，'
    : scope.agentCheckout==='required' ? '使用独立工作树，'
    : scope.agentCheckout==='main' ? '使用项目主目录，'
    : scope.baseCommit ? '从提交 ' + scope.baseCommit.slice(0,12) + ' 创建独立 Git 工作区，'
    : scope.ticketWorkspace ? '在项目内的工单工作区执行，' : '在项目目录里执行，')
    + '续接所选会话或携带项目上下文新开会话，分支和提交由 Agent 处理，做完汇报。';
}

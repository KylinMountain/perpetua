import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { id } from './domain.js';
import { departmentCall, type CheckQuota, type RecordUsage } from './resource-budget.js';
import type { Governance } from './governance.js';
import { agentKinds, dshCredentialsPatch, dshHeadlessArgs, type Agent, type AgentKind } from './agents.js';
import { EmployeeTeam } from './employee-team.js';
import { agentText } from './operations.js';

// 研发部 hands an approved goal to the Owner's chosen agent, which works in the project itself and manages its own
// branches and commits. Perpetua only checks the result: the acceptance test must be unchanged and must pass.

const exec = promisify(execFile);
const relative = z.string().min(1).max(240).refine(s => s.split('/').every(part => /^[\w][\w.-]*$/.test(part)));
export const engineeringScope = z.strictObject({ projectId: id, goal: z.string().trim().min(1).max(500), check: relative.optional(), employeeId: id.optional() })
  .refine(s => s.goal.length + (s.check?.length ?? 0) <= 860, '授权范围太长，无法在确认卡上完整显示');
type Scope = z.infer<typeof engineeringScope>;
type Job = { owner_id: string; project_id: string; report_id: string; project_version: number; goal: string; state: string;
  attempt: number; requested_runtime: AgentKind | null; employee_id: string | null; check_digest: string | null };
export type AgentRun = (agent: Agent, workspace: string, prompt: string, signal: AbortSignal | undefined, record: RecordUsage, started?: () => void) =>
  Promise<string | undefined>;
export type CheckRun = (workspace: string, check: string, signal?: AbortSignal) => Promise<{ passed: boolean; output: string }>;

const agentTimeoutMs = 60 * 60_000;
const checkTimeoutMs = 10 * 60_000;
const digest = async (path: string) => createHash('sha256').update(await readFile(path)).digest('hex');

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

export function deliveryPrompt(scope: Scope) {
  return `你是研发部，Owner 已批准下面这个目标，请在当前项目里完成它。

目标：${scope.goal}

- 怎么改、要不要开分支、何时提交，按这个项目平时的做法自己决定。
${scope.check ? `- 完成后运行 \`node --test ${scope.check}\` 确认通过。不要修改 ${scope.check}，Perpetua 会用它独立验收。\n` : ''}- 不要推送，不要发布，不要开 PR。
- 最后用两三句话说明做了什么、改动在哪个分支或提交上。`;
}

export const runDeliveryAgent: AgentRun = async (agent, workspace, prompt, signal, record, started) => {
  const scratch = await mkdtemp(join(tmpdir(), 'perpetua-engineering-'));
  try {
    let args: string[];
    if (agent.kind === 'dsh') {
      const patch = join(scratch, 'dsh-credentials.patch.yml');
      await writeFile(patch, dshCredentialsPatch, { mode: 0o600 });
      args = dshHeadlessArgs(patch);
    } else if (agent.kind === 'claude') {
      args = ['-p', '--output-format', 'json', '--no-session-persistence', '--permission-mode', 'dontAsk',
        '--allowedTools', 'Read,Write,Edit,Glob,Grep,Bash,WebSearch,WebFetch', '--max-turns', '200'];
    } else args = ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write', '-C', workspace, '-'];
    const child = exec(agent.bin, args, { cwd: workspace, signal, timeout: agentTimeoutMs, maxBuffer: 16_000_000 });
    if (started) child.child.once('spawn', started);
    child.child.stdin?.on('error', () => {});
    child.child.stdin?.end(prompt);
    try {
      const { stdout } = await child;
      record(stdout);
      return agentText(agent.kind, stdout);
    } catch (error) {
      record((error as { stdout?: string }).stdout ?? '');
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

  constructor(private db: DatabaseSync, private governance: Governance, private owner: string,
    private agent: (kind?: AgentKind) => Agent | undefined, private checkQuota?: CheckQuota,
    private run: AgentRun = runDeliveryAgent, private check: CheckRun = runCheck, private now: () => number = Date.now) {
    this.team = new EmployeeTeam(db, owner);
    db.prepare("UPDATE engineering_delivery SET state='interrupted' WHERE owner_id=? AND state='running'").run(owner);
  }

  async setup(raw: unknown) {
    const scope = engineeringScope.parse(raw);
    return this.governance.departmentTransaction(() => {
      if (!this.db.prepare("SELECT 1 FROM projects WHERE owner_id=? AND id=? AND state='active'").get(this.owner, scope.projectId)) return false;
      if (scope.employeeId && this.team.employee(scope.employeeId)?.department !== 'engineering') return false;
      return this.configure(scope);
    });
  }

  private configure(scope: Scope) {
    const goal = JSON.stringify(scope);
    const active = this.db.prepare(`SELECT 1 FROM engineering_delivery j JOIN department_reports r
      ON r.owner_id=j.owner_id AND r.report_id=j.report_id WHERE j.owner_id=? AND j.project_id=? AND j.goal=?
      AND (j.state IN ('queued','running','interrupted','review') OR (j.state='offered' AND r.superseded_at IS NULL
      AND json_extract(r.body,'$.decision.expiresAt')>? AND NOT EXISTS (SELECT 1 FROM project_directives x
        WHERE x.owner_id=j.owner_id AND x.source_report_id=j.report_id AND json_extract(x.payload,'$.optionId')!='continue')))`)
      .get(this.owner, scope.projectId, goal, this.now());
    if (active && JSON.stringify(this.spec(scope.projectId)) === goal) return true;
    this.db.prepare('INSERT INTO engineering_scopes VALUES (?,?,?) ON CONFLICT(owner_id,project_id) DO UPDATE SET spec=excluded.spec')
      .run(this.owner, scope.projectId, goal);
    const reportId = 'scope-' + randomUUID();
    const assignee = scope.employeeId && this.team.employee(scope.employeeId)?.name;
    const recorded = this.governance.reportFromDepartment(this.owner, { reportId, projectId: scope.projectId, department: 'engineering',
      kind: 'decision', factKey: 'engineering-scope', causationId: reportId, evidenceRefs: [reportId], createdAt: this.now(), urgency: 'now',
      summary: ((assignee ? '交给' + assignee + '研发「' : '开始研发「') + scope.goal + '」？' + plan(scope)).slice(0, 1000),
      decision: { options: [{ id: 'continue', label: '继续推进', cost: '一次 agent 调用', consequence: plan(scope).slice(0, 1000) },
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

  offer(project: string, report: string, spec: Scope) {
    this.db.prepare("INSERT INTO engineering_delivery(owner_id,report_id,project_id,project_version,goal,state,employee_id) VALUES (?,?,?,0,?,'offered',?)")
      .run(this.owner, report, project, JSON.stringify(spec), spec.employeeId ?? null);
  }

  authorize(report: string, version: number) {
    this.db.prepare("UPDATE engineering_delivery SET state='queued',project_version=? WHERE owner_id=? AND report_id=? AND state='offered'")
      .run(version, this.owner, report);
  }

  private eligibleWorkspace(job: Job) {
    const project = this.db.prepare(`SELECT p.workspace FROM projects p LEFT JOIN project_department d
      ON d.owner_id=p.owner_id AND d.project_id=p.id WHERE p.owner_id=? AND p.id=? AND p.version=? AND p.state='active'
      AND d.stopped_at IS NULL AND coalesce(d.department,'engineering')='engineering'`).get(this.owner, job.project_id, job.project_version);
    if (!project || JSON.stringify(this.spec(job.project_id)) !== job.goal) return null;
    return String(project.workspace);
  }

  private finish(job: Job, state: 'done' | 'blocked', detail: string) {
    const employee = job.employee_id && this.team.employee(job.employee_id);
    const waiting = employee && state === 'done';
    const summary = employee ? employee.name + ' · ' + (waiting ? '提交 Owner 评审。' : '') + detail : detail;
    this.governance.departmentTransaction(() => {
      if (!this.db.prepare(`SELECT 1 FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=?
        AND state IN ('queued','running','interrupted')`).get(this.owner, job.report_id, job.attempt)) return;
      this.governance.reportFromDepartment(this.owner, { reportId: receiptId('delivery', job), projectId: job.project_id,
        department: 'engineering', kind: waiting ? 'review' : state === 'done' ? 'result' : 'blocked', factKey: 'delivery-' + job.report_id,
        causationId: job.report_id, urgency: 'digest', evidenceRefs: [job.report_id], summary: summary.slice(0, 1000), createdAt: this.now() });
      this.db.prepare('UPDATE engineering_delivery SET state=?,finished_at=?,detail=? WHERE owner_id=? AND report_id=?')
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

  resume(raw: unknown) {
    const { reportId, attempt, runtime } = z.strictObject({ reportId: id,
      attempt: z.number().int().positive(), runtime: z.enum(agentKinds) }).parse(raw);
    return this.governance.departmentTransaction(() => {
      const job = this.db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=? AND attempt=?
        AND state='returned' AND exit_confirmed=1 AND employee_id IS NOT NULL`).get(this.owner, reportId, attempt) as Job | undefined;
      if (!job || !this.eligibleWorkspace(job)) return false;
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

  // Checks the agent's result against the frozen acceptance test and reports it.
  private async accept(job: Job, scope: Scope, workspace: string, said: string | undefined, signal?: AbortSignal) {
    const note = said?.trim() ? '\nagent 说明：' + said.trim().slice(0, 500) : '';
    if (!scope.check) return this.finish(job, 'done', `研发部完成了「${scope.goal}」，没有配置验收测试。${note}`);
    const now = await digest(join(workspace, scope.check)).catch(() => null);
    if (now !== job.check_digest) return this.finish(job, 'blocked', `验收文件 ${scope.check} 被改动或删除了，结果不能作数。${note}`);
    const result = await this.check(workspace, scope.check, signal);
    this.db.prepare('UPDATE engineering_delivery SET evidence=? WHERE owner_id=? AND report_id=? AND attempt=?')
      .run(JSON.stringify(result), this.owner, job.report_id, job.attempt);
    this.finish(job, result.passed ? 'done' : 'blocked', result.passed
      ? `「${scope.goal}」已完成，${scope.check} 独立验收通过。${note}`
      : `「${scope.goal}」验收没通过：${scope.check} 仍然失败。${note}\n${result.output.slice(-400)}`);
  }

  async next(signal?: AbortSignal) {
    const job = this.db.prepare(`SELECT * FROM engineering_delivery WHERE owner_id=? AND state IN ('queued','interrupted')
      ORDER BY rowid LIMIT 1`).get(this.owner) as Job | undefined;
    if (!job) return false;
    try {
      const workspace = this.eligibleWorkspace(job);
      if (!workspace) throw new Error('项目版本、研发目标或部门已变化');
      const scope = engineeringScope.parse(JSON.parse(job.goal));
      if (job.state === 'interrupted') {
        // The agent may or may not have finished; check what is there instead of asking it again.
        if (!scope.check) throw new Error(`「${scope.goal}」的 agent 调用被中断，没有验收测试，无法确认结果，请查看项目目录。`);
        await this.accept(job, scope, workspace, '上次调用被中断，以下是项目当前状态的验收结果。', signal);
        return true;
      }
      const employee = job.employee_id ? this.team.employee(job.employee_id) : undefined;
      const claimed = this.governance.departmentTransaction(() => {
        if (!this.db.prepare(`UPDATE engineering_delivery SET state='running',accepted_at=coalesce(accepted_at,?)
          WHERE owner_id=? AND report_id=? AND state='queued'`).run(this.now(),this.owner,job.report_id).changes) return false;
        if (employee && job.attempt === 1) {
          const receipt = this.governance.reportFromDepartment(this.owner, { reportId: 'accepted-' + job.report_id,
            projectId: job.project_id, department: 'engineering', kind: 'accepted', factKey: 'accepted-' + job.report_id,
            causationId: job.report_id, evidenceRefs: [job.report_id], createdAt: this.now(), urgency: 'digest',
            summary: employee.name + '已接单「' + scope.goal + '」，下一步在项目目录执行并提交评审。' });
          if (receipt.status === 'denied') throw new Error(receipt.reason);
        }
        return true;
      });
      if (!claimed) return false;
      const agent = this.agent(job.requested_runtime ?? employee?.runtime ?? undefined);
      if (!agent) throw new Error('设置里给研发部选的 agent 在本机找不到可执行文件');
      let handoff = '';
      if (job.attempt > 1) {
        const prior = this.db.prepare(`SELECT runtime,detail,evidence,checkout FROM engineering_attempt_history
          WHERE owner_id=? AND report_id=? AND attempt=?`).get(this.owner, job.report_id, job.attempt - 1);
        if (!prior || await checkoutReference(workspace) !== prior.checkout) throw new Error('工作区、分支或提交已变化，请先核对上次交付。');
        handoff = '\n上次执行和 Owner 的评审意见如下。先核对工作区已有产物，再按原目标继续。\n' + JSON.stringify(prior);
      }
      if (scope.check) {
        const current = await digest(join(workspace, scope.check)).catch(() => { throw new Error('验收文件不存在：' + scope.check); });
        if (job.attempt > 1 && current !== job.check_digest) throw new Error('原工单的验收文件已变化，不能继续执行。');
        job.check_digest = current;
      }
      this.db.prepare("UPDATE engineering_delivery SET check_digest=? WHERE owner_id=? AND report_id=?")
        .run(job.check_digest, this.owner, job.report_id);
      const prompt = deliveryPrompt(scope) + (employee ? '\n接单员工：' + employee.name + '\n工作指令：' + employee.instructions : '') + handoff;
      const started = () => {
        const current = this.db.prepare(`UPDATE engineering_delivery SET actual_runtime=? WHERE owner_id=? AND report_id=?
          AND state='running' AND attempt=?`).run(agent.kind, this.owner, job.report_id, job.attempt);
        if (!current.changes) this.db.prepare(`UPDATE engineering_attempt_history SET runtime=coalesce(runtime,?)
          WHERE owner_id=? AND report_id=? AND attempt=?`).run(agent.kind, this.owner, job.report_id, job.attempt);
      };
      const said = await departmentCall(this.db, this.owner, job.project_id, 'engineering', agent.kind, this.checkQuota,
        record => this.run(agent, workspace, prompt, signal, record, started), this.now);
      if (employee) {
        const checkout = await checkoutReference(workspace);
        this.db.prepare(`UPDATE engineering_delivery SET exit_confirmed=1,checkout=?
          WHERE owner_id=? AND report_id=? AND attempt=? AND state='running'`).run(checkout, this.owner, job.report_id, job.attempt);
      }
      await this.accept(job, scope, workspace, said, signal);
    } catch (error) {
      if (!signal?.aborted) this.finish(job, 'blocked', String((error as Error).message ?? error).slice(0, 650));
    }
    return true;
  }
}

function plan(scope: Scope) {
  return '由研发部选的 agent 在项目目录里完成，分支和提交由它自己处理' + (scope.check ? `，完成后用 ${scope.check} 独立验收。` : '。');
}

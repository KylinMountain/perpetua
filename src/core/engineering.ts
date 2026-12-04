import type { EngineeringDelivery } from './engineering-delivery.js';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { DepartmentReport } from './domain.js';
import type { Governance } from './governance.js';
import { formatter, localTime } from './owner-attention.js';
import type { DiscoveredWorkspace } from './project-discovery.js';
import { secretarySchedule } from './secretary.js';
import { worktreeBase } from './engineering-worktree.js';

// Activities, accepted deliveries and goal gaps are separate facts. Patrol reuses durable decisions and existing
// execution ownership; it never infers a new call budget from a commit, a session or an already completed scope.

export type GitActivity = { lastCommitAt: number | null; commitsLastDay: number; uncommitted: number; branch: string | null };
export type GitReader = (workspace: string, since: number, signal?: AbortSignal) => Promise<GitActivity | undefined>;
export type PatrolConfig = {
  discover: () => Promise<DiscoveredWorkspace[]>;
  git?: GitReader;
  delivery?: EngineeringDelivery;
  now?: () => number;
  /** Local minute of day the patrol runs; before the 08:30 morning brief by default. */
  minute?: number;
};

const dayMs = 86_400_000;
export const stallDays = 3;
const pauseDays = 7;
const toolNames = { codex: 'Codex', claude: 'Claude Code', dsh: 'DSH' } as const;

const git = (cwd: string, args: string[], signal?: AbortSignal) => new Promise<string | undefined>(resolve =>
  execFile('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', cwd, ...args],
    { encoding: 'utf8', timeout: 15_000, maxBuffer: 4 * 1024 * 1024, signal },
    (error, stdout) => resolve(error ? undefined : stdout)));

export const readGitActivity: GitReader = async (workspace, since, signal) => {
  const head = await git(workspace, ['log', '-1', '--format=%ct'], signal);
  if (head === undefined) return;
  const recent = await git(workspace, ['log', `--since=${Math.floor(since / 1000)}`, '--format=%ct'], signal) ?? '';
  const status = await git(workspace, ['status', '--porcelain'], signal) ?? '';
  const branch = (await git(workspace, ['branch', '--show-current'], signal))?.trim() || null;
  return { lastCommitAt: head.trim() ? Number(head.trim()) * 1000 : null, commitsLastDay: recent.split('\n').filter(Boolean).length,
    uncommitted: status.split('\n').filter(Boolean).length, branch };
};

function ago(now: number, at: number) {
  const minutes = Math.max(1, Math.round((now - at) / 60_000));
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} 小时前`;
  return `${Math.floor(minutes / 1440)} 天前`;
}

type GoalRow = { id:string; title:string; baseline:string; target:string; criteria:string; version:number; kind:string; state:string;
  review_interval_ms:number; created_at:number; updated_at:number };
type CommitmentRow = { id:string; goal_id:string; goal_version:number; deliverable:string; due_at:number; created_at:number };
type DeliveryRow = { report_id:string; goal:string; state:string; attempt:number; attempt_count:number; finished_at:number|null;
  parent_request_id:string|null; correlation_id:string|null; employee_snapshot:string|null; accepted_at:number|null; receipt_at:number|null;
  body:string|null; superseded_at:number|null; has_owner_review:number; has_verified_check:number };
type AcceptedReceipt = { id:string; at:number; goalId:string|null; goalVersion:number|null; job?:DeliveryRow };
const factHash=(value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,40);
const goalCorrelation=(projectId:string,goal:GoalRow) => 'goal-'+factHash([projectId,goal.id,goal.version]);
type ProjectRow = { id: string; title: string; workspace: string; state: string; createdAt: number };

export class EngineeringPatrol {
  constructor(private readonly db: DatabaseSync, private readonly governance: Governance, private readonly ownerId: string,
    private readonly config: PatrolConfig) {}

  private now() { return (this.config.now ?? Date.now)(); }

  private report(projectId: string, report: Omit<DepartmentReport, 'reportId' | 'department' | 'projectId' | 'createdAt'>) {
    const reportId = 'patrol-' + randomUUID();
    return { reportId, ...this.governance.reportFromDepartment(this.ownerId,
      { reportId, department: 'engineering', projectId, createdAt: this.now(), ...report }) };
  }

  // Projects that belong to 研发部 (assigned to it, or never assigned) and are not paused or stopped. Progress is
  // reported for quiet (draft) projects too; only active projects are asked about stalls.
  private projects(): ProjectRow[] {
    return this.db.prepare(`SELECT p.id,p.title,p.workspace,p.state,p.created_at AS createdAt FROM projects p
      LEFT JOIN project_department d ON d.owner_id=p.owner_id AND d.project_id=p.id
      WHERE p.owner_id=? AND p.state IN ('active','draft') AND d.stopped_at IS NULL AND coalesce(d.department,'engineering')='engineering'
      ORDER BY p.id`).all(this.ownerId) as unknown as ProjectRow[];
  }

  async runDue(signal?: AbortSignal): Promise<boolean> {
    const now = this.now();
    const { timeZone } = secretarySchedule(this.db, this.ownerId);
    const { day: today, minute } = localTime(formatter(timeZone), now);
    if (minute < (this.config.minute ?? 7 * 60 + 45)) return false;
    const last = this.db.prepare('SELECT last_run_day FROM engineering_patrol WHERE owner_id=?').get(this.ownerId)?.last_run_day;
    if (last === today) return false;
    this.db.prepare(`INSERT INTO engineering_patrol VALUES (?,?,?) ON CONFLICT(owner_id) DO UPDATE SET last_run_day=excluded.last_run_day,
      ran_at=excluded.ran_at`).run(this.ownerId, today, now);
    // A runtime observer must never throw: one failed scan skips today's patrol instead of stopping the daemon.
    try { await this.patrol(today, signal); } catch { return !signal?.aborted; }
    return true;
  }

  private progress(project:ProjectRow) {
    const goals=this.db.prepare('SELECT * FROM goals WHERE owner_id=? AND project_id=? ORDER BY updated_at,id').all(this.ownerId,project.id) as unknown as GoalRow[];
    const commitments=this.db.prepare('SELECT * FROM open_commitments WHERE owner_id=? AND project_id=? ORDER BY due_at,id').all(this.ownerId,project.id) as unknown as CommitmentRow[];
    const jobs=this.db.prepare(`SELECT j.*,r.body,r.superseded_at,
      EXISTS(SELECT 1 FROM department_reports x WHERE x.owner_id=j.owner_id AND x.project_id=j.project_id
        AND x.report_id='review-' || j.report_id || CASE WHEN j.attempt=1 THEN '' ELSE '-' || j.attempt END
        AND json_extract(x.body,'$.kind')='result') AS has_owner_review,
      (json_extract(j.evidence,'$.passed')=1 AND j.check_digest IS NOT NULL) AS has_verified_check,
      (SELECT max(json_extract(x.body,'$.createdAt')) FROM department_reports x WHERE x.owner_id=j.owner_id
        AND x.project_id=j.project_id AND json_extract(x.body,'$.factKey')='delivery-' || j.report_id
        AND json_extract(x.body,'$.kind')='result') AS receipt_at
      FROM engineering_delivery j LEFT JOIN department_reports r ON r.owner_id=j.owner_id AND r.report_id=j.report_id
      WHERE j.owner_id=? AND j.project_id=? ORDER BY j.rowid DESC`).all(this.ownerId,project.id) as unknown as DeliveryRow[];
    const receipts:AcceptedReceipt[]=jobs.filter(job => job.state === 'done' && (job.has_owner_review || (job.has_verified_check && job.attempt_count>0)))
      .map(job => ({id:job.report_id,at:Number(job.receipt_at ?? job.finished_at ?? 0),goalId:null,goalVersion:null,job}));
    receipts.push(...this.db.prepare(`SELECT e.id,e.recorded_at AS at,t.goal_id AS goalId,t.goal_version AS goalVersion
      FROM evaluations e JOIN tasks t ON t.owner_id=e.owner_id AND t.project_id=e.project_id AND t.id=e.task_id
      WHERE e.owner_id=? AND e.project_id=? AND e.verdict='accepted'`).all(this.ownerId,project.id) as unknown as AcceptedReceipt[]);
    receipts.sort((a,b)=>b.at-a.at);
    return {goals,commitments,jobs,receipts};
  }

  private related(project:ProjectRow,job:DeliveryRow,goal:GoalRow|null,commitments:CommitmentRow[]) {
    if (!goal) return true;
    const scope=JSON.parse(job.goal) as Parameters<EngineeringDelivery['offer']>[2];
    return job.correlation_id === goalCorrelation(project.id,goal) || job.parent_request_id === goal.id
      || commitments.some(item => item.id === job.parent_request_id || item.deliverable === scope.goal)
      || scope.goal === goal.target;
  }

  private waiting(project:ProjectRow,goal:GoalRow|null,commitments:CommitmentRow[],jobs:DeliveryRow[]) {
    const now=this.now();
    const relevant=jobs.filter(job => this.related(project,job,goal,commitments));
    for (const job of relevant) {
      if (['queued','running','interrupted','awaiting_worker','awaiting_resource','unknown_start','review','returned','draining'].includes(job.state)) {
        const employee=job.employee_snapshot && JSON.parse(job.employee_snapshot) as {name:string|null};
        return {reason:`等待现有工单 ${job.report_id}（${employee && employee.name || '原负责员工'}，状态 ${job.state}）续办或核对回执，不重复派工。`,refs:[job.report_id]};
      }
      if (job.state === 'offered' && job.body && job.superseded_at === null) {
        const report=JSON.parse(job.body) as DepartmentReport;
        if (report.decision && report.decision.expiresAt>now && !this.db.prepare(`SELECT 1 FROM project_directives
          WHERE owner_id=? AND source_report_id=? AND kind='choose'`).get(this.ownerId,job.report_id))
          return {reason:`等待本目标的已呈交决定 ${job.report_id}；未获答复只挂起该目标，不重新派工。`,refs:[job.report_id]};
      }
      const scope=JSON.parse(job.goal) as Parameters<EngineeringDelivery['offer']>[2];
      if (job.state === 'done' && scope.editorial) {
        const draft=this.db.prepare(`SELECT h.draft_id,j.state,a.cancellation_state,a.exit_confirmed FROM engineering_editorial_handoffs h
          JOIN operations_draft_jobs j ON j.owner_id=h.owner_id AND j.draft_id=h.draft_id LEFT JOIN operations_draft_assignments a
          ON a.owner_id=h.owner_id AND a.draft_id=h.draft_id WHERE h.owner_id=? AND h.report_id=?`).get(this.ownerId,job.report_id);
        if (!draft || (draft.state !== 'complete' && !(draft.cancellation_state === 'cancelled' && draft.exit_confirmed)))
          return {reason:`工程工单 ${job.report_id} 已验收，原委托仍等待${draft ? '文章 '+draft.draft_id+'（'+draft.state+'）' : '已授权的内容交接'}。`,refs:[job.report_id,...(draft ? [String(draft.draft_id)] : [])]};
      }
    }
    const task=this.db.prepare(`SELECT id,state FROM tasks WHERE owner_id=? AND project_id=? ${goal ? 'AND goal_id=? AND goal_version=?' : ''}
      AND state IN ('queued','running','verifying','unknown') ORDER BY created_at LIMIT 1`)
      .get(this.ownerId,project.id,...(goal ? [goal.id,goal.version] : []));
    if (task) return {reason:`等待已授权任务 ${task.id}（${task.state}）及其验收回执，不重复创建工程调用。`,refs:[String(task.id)]};
    const wake=this.db.prepare('SELECT due_at,claim_expires_at FROM wakeups WHERE owner_id=? AND project_id=? AND pending=1 AND claim_token IS NOT NULL AND claim_expires_at>?').get(this.ownerId,project.id,now);
    if (wake) return {reason:'等待正在处理的项目复核唤醒；其租约到 '+new Date(Number(wake.claim_expires_at)).toISOString()+'，本轮不重复派发。',refs:[]};
    return null;
  }

  async patrol(day: string, signal?: AbortSignal) {
    const now=this.now();
    const workspaces=new Map((await this.config.discover()).map(item=>[item.workspace,item]));
    const summary={progressed:0,stalled:0};
    for (const project of this.projects()) {
      if (signal?.aborted) break;
      const found=workspaces.get(project.workspace);
      const session=found?.sessions.filter(item=>item.lastActiveAt !== null).sort((a,b)=>(b.lastActiveAt ?? 0)-(a.lastActiveAt ?? 0))[0];
      const activity=await (this.config.git ?? readGitActivity)(project.workspace,now-dayMs,signal);
      if (signal?.aborted) break;
      const lastActivity=Math.max(session?.lastActiveAt ?? 0,activity?.lastCommitAt ?? 0) || null;
      const {goals,commitments,jobs,receipts}=this.progress(project);
      const latest=receipts[0];
      const recentAccepted=latest && now-latest.at<dayMs;
      if (recentAccepted) summary.progressed++;
      const activityFacts=[activity?.commitsLastDay ? `${activity.commitsLastDay} 次提交` : null,
        session?.lastActiveAt ? `最近在 ${toolNames[session.tool]} 会话里，${ago(now,session.lastActiveAt)}` : null,
        activity?.uncommitted ? `${activity.uncommitted} 个文件还没提交` : null,activity?.branch ? `分支 ${activity.branch}` : null].filter(Boolean);
      if ((lastActivity !== null && now-lastActivity<dayMs) || recentAccepted) this.report(project.id,{
        factKey:('engineering-observation-'+project.id).slice(0,128),causationId:'patrol-'+day,kind:'result',urgency:'digest',
        evidenceRefs:[project.id,...(latest ? [latest.id] : []),...goals.slice(0,3).map(goal=>goal.id),...commitments.slice(0,3).map(item=>item.id)],
        summary:`${day} 巡检：「${project.title}」活动记录：${activityFacts.join('，') || '没有新的会话或提交'}。验收交付：${latest ? latest.id+'，'+new Date(latest.at).toISOString() : '尚无可核验的 accepted 交付'}。${goals.length ? '当前目标：'+goals.slice(0,2).map(goal=>goal.title+' v'+goal.version+'，基线 '+goal.baseline.slice(0,80)+' → 目标 '+goal.target.slice(0,100)).join('；')+'。' : '尚未设定可核对的目标差距。'}未兑现承诺 ${commitments.length} 项。`.slice(0,1000)
      });
      if (project.state !== 'active') continue;
      for (const goal of goals.length ? goals : [null]) {
        if (goal && goal.state !== 'active') continue;
        const open=commitments.filter(item=>!goal || (item.goal_id === goal.id && item.goal_version === goal.version));
        const relevant=receipts.filter(item=>!goal || (item.goalId === goal.id && item.goalVersion === goal.version)
          || (item.job && item.at>=goal.updated_at && this.related(project,item.job,goal,open)));
        const accepted=relevant[0];
        const anchor=Math.max(project.createdAt,goal?.updated_at ?? 0,accepted?.at ?? 0);
        const reviewMs=goal?.review_interval_ms ?? stallDays*dayMs;
        const reviewDue=anchor+reviewMs;
        if (now<reviewDue && now<anchor+stallDays*dayMs) continue;
        const factKey='engineering-gap-'+factHash({project:project.id,goal:goal ? [goal.id,goal.version] : null,
          commitments:open.map(item=>[item.id,item.goal_version]),accepted:accepted?.id ?? null});
        const evidenceRefs=[project.id,...(goal ? [goal.id] : []),...open.slice(0,6).map(item=>item.id),...(accepted ? [accepted.id] : [])];
        const gap=goal ? `目标「${goal.title}」v${goal.version}，基线 ${goal.baseline.slice(0,100)} → 目标 ${goal.target.slice(0,160)}。`
          : '项目尚无明确的后续目标和验收标准。';
        const obligations=open.length ? '未兑现承诺：'+open.slice(0,3).map(item=>item.id+'「'+item.deliverable.slice(0,100)+'」'+(item.due_at<=now ? '（已到期）' : '（到期 '+new Date(item.due_at).toISOString()+'）')).join('；')+'。' : '没有未兑现的当前版本承诺。';
        const wait=this.waiting(project,goal,open,jobs);
        if (wait) {
          this.report(project.id,{factKey:factKey+'-status',causationId:'patrol-'+day,kind:'result',urgency:'digest',evidenceRefs:[...evidenceRefs,...wait.refs].slice(0,16),summary:(gap+obligations+wait.reason).slice(0,1000)});
          continue;
        }
        const achieved=goal && this.db.prepare('SELECT outcome_id FROM goal_achievements WHERE owner_id=? AND project_id=? AND goal_id=? AND goal_version=?').get(this.ownerId,project.id,goal.id,goal.version);
        const acceptedOpen=open.find(item=>relevant.some(receipt=>receipt.job?.parent_request_id === item.id));
        if (achieved || acceptedOpen || (!open.length && accepted)) {
          const reason=achieved ? '该目标版本已有已验证结果 '+achieved.outcome_id+'；按既有目标周期继续观察，等待明确的新差距。'
            : acceptedOpen ? '承诺 '+acceptedOpen.id+' 已有工程验收，但承诺兑现尚未记录；先核对关联验收与目标标准，不重复实现同一交付。'
              : '本轮交付 '+accepted!.id+' 已验收；暂无新的未兑现承诺，等待既有目标复核或明确的下一目标，不重复已完成工单。';
          this.report(project.id,{factKey,causationId:'patrol-'+day,kind:'result',urgency:'digest',evidenceRefs,
            summary:(gap+obligations+reason).slice(0,1000)});
          continue;
        }
        const raised=this.db.prepare(`SELECT max(s.raised_at) AS at FROM engineering_stalls s JOIN department_reports r
          ON r.owner_id=s.owner_id AND r.report_id=s.report_id WHERE s.owner_id=? AND s.project_id=? AND r.fact_key=?`)
          .get(this.ownerId,project.id,factKey)?.at as number|null;
        if (raised && now-raised<stallDays*dayMs) continue;
        const configured=this.config.delivery?.spec(project.id);
        const exhausted=configured && jobs.some(job=>JSON.stringify(JSON.parse(job.goal)) === JSON.stringify(configured) && job.attempt_count>0);
        const previousDone=configured && jobs.some(job=>job.state === 'done' && JSON.parse(job.goal).goal === configured.goal);
        const usable=configured && !exhausted && !previousDone && (!configured.continuation || configured.continuation.expiresAt>now) ? configured : null;
        const next=open[0]?.deliverable ?? goal?.target;
        let spec:Parameters<EngineeringDelivery['offer']>[2]|null=null;
        if (next && next.trim().length<=500 && !jobs.some(job=>job.state === 'done' && JSON.parse(job.goal).goal === next))
          spec={projectId:project.id,goal:next,requireOwnerReview:true,parentRequestId:open[0]?.id ?? goal!.id,
            correlationId:goal ? goalCorrelation(project.id,goal) : project.id};
        else if (!goal && !open.length) spec=usable;
        if (!this.config.delivery) spec=null;
        if (spec && this.config.delivery) {
          const base=await worktreeBase(project.workspace);
          if (signal?.aborted) break;
          if (base) spec={...spec,baseCommit:base};
        }
        const stalled=now-anchor>=stallDays*dayMs;
        const idle=lastActivity === null ? '还没有任何会话或提交记录' : now-lastActivity>=dayMs
          ? `已经 ${Math.floor((now-lastActivity)/dayMs)} 天没有会话也没有提交` : '近期仍有会话或提交，但尚无新的验收交付';
        const proposal=spec ? `建议下一步交付「${spec.goal}」；沿用目标与承诺标准，只提出本次有限范围，待 Owner 决定后执行。`
          : next ? '下一交付描述尚不能收敛为单次有限工单；需核对范围、验收标准和调用预算。'
            : exhausted ? '原调用授权已经使用，不能续额或重复执行；等待补齐明确的下一交付与验收标准。'
              : '等待明确的下一交付、验收标准和调用预算；当前没有可安全派发的新工单。';
        const recorded=this.governance.departmentTransaction(()=>{
          const current=this.db.prepare(`SELECT p.state,d.stopped_at,d.department FROM projects p LEFT JOIN project_department d
            ON d.owner_id=p.owner_id AND d.project_id=p.id WHERE p.owner_id=? AND p.id=?`).get(this.ownerId,project.id);
          if (!current || current.state !== 'active' || current.stopped_at != null || (current.department && current.department !== 'engineering')) return {status:'denied'};
          if (goal) {
            const currentGoal=this.db.prepare('SELECT version,state FROM goals WHERE owner_id=? AND project_id=? AND id=?').get(this.ownerId,project.id,goal.id);
            if (!currentGoal || Number(currentGoal.version) !== goal.version || currentGoal.state !== 'active') return {status:'denied'};
          }
          const result=this.report(project.id,{factKey,causationId:'patrol-'+day,kind:stalled ? 'stalled' : 'decision',urgency:'digest',evidenceRefs,
            summary:(`${day} 巡检：「${project.title}」${stalled ? '验收交付已停滞 '+Math.floor((now-anchor)/dayMs)+' 天；' : '已到目标复核窗口；'}${idle}${activity?.uncommitted ? '，还有 '+activity.uncommitted+' 个文件没提交' : ''}。`+gap+obligations+proposal).slice(0,1000),
            decision:{options:[
              {id:'continue',label:spec ? '推进这项交付' : '等待补齐范围',cost:spec ? spec.continuation ? `最多 ${spec.continuation.maxAttempts} 次调用` : '一次 Agent 调用' : '无',
                consequence:spec ? (`交付「${spec.goal}」。`+(spec.check ? '按原测试 '+spec.check+' 验收。' : '提交可核对产物供 Owner 验收。')+(spec.continuation ? '最多 '+spec.continuation.maxAttempts+' 次调用，'+new Date(spec.continuation.expiresAt).toISOString()+' 到期。' : '仅本次调用，不自动续额。')).slice(0,1000)
                  : '保留现有证据与承诺，等待具体范围；不会因选继续而调用 Agent。下一提醒窗再核对。'},
              {id:'pause',label:`暂停 ${pauseDays} 天`,cost:'无',consequence:`项目暂停，${pauseDays} 天后自动恢复再看。`},
              {id:'stop',label:'不再推进',cost:'无',consequence:'项目停止，以后不再巡检、不再提起。'}],recommendedOptionId:'continue',
              expiresAt:Math.min(now+stallDays*dayMs,spec?.continuation?.expiresAt ?? Number.MAX_SAFE_INTEGER),safeDefault:'defer'}});
          if (result.status === 'recorded') {
            if (spec) this.config.delivery?.offer(project.id,result.reportId,spec);
            this.db.prepare('INSERT INTO engineering_stalls VALUES (?,?,?,?,NULL,NULL)').run(this.ownerId,result.reportId,project.id,now);
          }
          return result;
        });
        if (recorded.status === 'recorded' && stalled) summary.stalled++;
      }
    }
    return summary;
  }

  // Applies the Owner's answers to stall decisions as project directives.
  applyAnswers(): boolean {
    const row = this.db.prepare(`SELECT s.report_id,s.project_id,x.payload,x.decided_at,d.entity_version FROM engineering_stalls s
      JOIN project_directives x ON x.owner_id=s.owner_id AND x.kind='choose' AND x.source_report_id=s.report_id
      JOIN decisions d ON d.actor_id=x.owner_id AND d.command_id=x.directive_id
      WHERE s.owner_id=? AND s.handled_at IS NULL ORDER BY x.decided_at LIMIT 1`).get(this.ownerId) as Record<string, string | number> | undefined;
    if (!row) return false;
    const choice = String(JSON.parse(String(row.payload)).optionId);
    const now = this.now();
    let outcome = choice;
    if (choice === 'continue') this.config.delivery?.authorize(String(row.report_id), Number(row.entity_version));
    if (choice === 'pause' || choice === 'stop') {
      const result = this.governance.command(this.ownerId, {
        version: 1, commandId: `patrol-${String(row.report_id)}`.slice(0, 128), type: 'RecordProjectDirective', projectId: String(row.project_id),
        expectedVersion: Number(row.entity_version),
        payload: choice === 'pause'
          ? { kind: 'pause', expiresAt: Number(row.decided_at) + pauseDays * dayMs, payload: { condition: '研发部巡检：你选了暂停一周' } }
          : { kind: 'stop', payload: {} },
      });
      if (result.verdict !== 'allow') outcome = `${choice}:${result.reason}`;
    }
    this.db.prepare('UPDATE engineering_stalls SET handled_at=?,outcome=? WHERE owner_id=? AND report_id=?')
      .run(now, outcome, this.ownerId, row.report_id);
    return true;
  }

  overview() {
    return {
      lastRunDay: (this.db.prepare('SELECT last_run_day FROM engineering_patrol WHERE owner_id=?').get(this.ownerId)?.last_run_day as string | undefined) ?? null,
      stalls: this.db.prepare(`SELECT report_id AS reportId,project_id AS projectId,raised_at AS raisedAt,handled_at AS handledAt,outcome
        FROM engineering_stalls WHERE owner_id=? ORDER BY raised_at DESC,rowid DESC LIMIT 20`).all(this.ownerId),
    };
  }
}

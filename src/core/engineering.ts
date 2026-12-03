import type { EngineeringDelivery } from './engineering-delivery.js';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { DepartmentReport } from './domain.js';
import type { Governance } from './governance.js';
import { formatter, localTime } from './owner-attention.js';
import type { DiscoveredWorkspace } from './project-discovery.js';
import { secretarySchedule } from './secretary.js';

// 研发部's daily patrol. It reads what the Owner's own sessions and git already record (it never runs an agent)
// and reports to the secretary: a short progress note for projects that moved in the last day, and a decision for
// projects idle for three days or more. The Owner's answer to a stall is applied here: keep going, pause a week, or stop.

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

  async patrol(day: string, signal?: AbortSignal) {
    const now = this.now();
    const workspaces = new Map((await this.config.discover()).map(item => [item.workspace, item]));
    const summary = { progressed: 0, stalled: 0 };
    for (const project of this.projects()) {
      if (signal?.aborted) break;
      const found = workspaces.get(project.workspace);
      const session = found?.sessions.find(item => item.lastActiveAt !== null);
      const activity = await (this.config.git ?? readGitActivity)(project.workspace, now - dayMs, signal);
      if (signal?.aborted) break;
      const last = Math.max(session?.lastActiveAt ?? 0, activity?.lastCommitAt ?? 0) || null;
      const evidenceRefs = [project.id];
      if (last !== null && now - last < dayMs) {
        const facts = [
          activity?.commitsLastDay ? `${activity.commitsLastDay} 次提交` : null,
          session?.lastActiveAt ? `最近在 ${toolNames[session.tool]} 会话里，${ago(now, session.lastActiveAt)}` : null,
          activity?.uncommitted ? `${activity.uncommitted} 个文件还没提交` : null,
          activity?.branch ? `分支 ${activity.branch}` : null,
        ].filter(Boolean);
        this.report(project.id, { factKey: `engineering-progress-${project.id}`.slice(0, 128), causationId: `patrol-${day}`,
          kind: 'result', urgency: 'digest', evidenceRefs, summary: `${day} 巡检：「${project.title}」过去一天有进展：${facts.join('，')}。` });
        summary.progressed++;
        continue;
      }
      if (project.state !== 'active' || now - Math.max(project.createdAt, last ?? 0) < stallDays * dayMs) continue;
      // An authorized repair or resource wait already owns the next action; another stall decision would ask
      // the Owner to approve the same work again and could invalidate its pinned project version.
      if (this.config.delivery?.pending(project.id)) continue;
      // Confirming a delivery scope is recorded beside stalls but is not a stall reminder.
      const raised = this.db.prepare(`SELECT max(raised_at) AS at FROM engineering_stalls WHERE owner_id=? AND project_id=? AND report_id NOT LIKE 'scope-%'`)
        .get(this.ownerId, project.id)?.at as number | null;
      // An answered or ignored stall is not raised again until another stall window has passed.
      if (raised && now - raised < stallDays * dayMs) continue;
      const idle = last === null ? '还没有任何会话或提交记录' : `已经 ${Math.floor((now - last) / dayMs)} 天没有会话也没有提交`;
      const configured = this.config.delivery?.spec(project.id);
      const spec = configured?.continuation && configured.continuation.expiresAt <= now ? null : configured;
      const recorded = this.governance.departmentTransaction(() => {
        const result = this.report(project.id, {
          factKey: `engineering-stalled-${project.id}`.slice(0, 128), causationId: `patrol-${day}`, kind: 'stalled', urgency: 'digest',
          evidenceRefs, summary: `${day} 巡检：「${project.title}」${idle}${activity?.uncommitted ? `，还有 ${activity.uncommitted} 个文件没提交` : ''}。接下来怎么办？`,
          decision: {
            options: [
              { id: 'continue', label: '继续推进', cost: spec ? this.config.delivery!.cost(project.id) : '无',
                consequence: spec ? `在项目里继续「${spec.goal}」${spec.check ? `，用 ${spec.check} 独立验收` : '；没有验收配置，只记录未验收输出'}。${spec.continuation ? `验收失败时可继续，最多 ${spec.continuation.maxAttempts} 次调用（含首轮），${new Date(spec.continuation.expiresAt).toISOString()} 到期，通过立即停止。` : ''}`.slice(0,1000) : `先不打扰，${stallDays} 天后还没动静再问。去研发部页面拿续接命令。` },
              { id: 'pause', label: `暂停 ${pauseDays} 天`, cost: '无', consequence: `项目暂停，${pauseDays} 天后自动恢复再看。` },
              { id: 'stop', label: '不再推进', cost: '无', consequence: '项目停止，以后不再巡检、不再提起。' },
            ],
            recommendedOptionId: 'continue', expiresAt: Math.min(now + stallDays * dayMs,
              spec?.continuation?.expiresAt ?? Number.MAX_SAFE_INTEGER), safeDefault: 'defer',
          },
        });
        if (result.status === 'recorded') {
          if (spec) this.config.delivery?.offer(project.id, result.reportId, spec);
          this.db.prepare('INSERT INTO engineering_stalls VALUES (?,?,?,?,NULL,NULL)').run(this.ownerId, result.reportId, project.id, now);
        }
        return result;
      });
      if (recorded.status === 'recorded') summary.stalled++;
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

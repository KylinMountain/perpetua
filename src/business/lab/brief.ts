import type { DatabaseSync } from 'node:sqlite';
import type { DepartmentReport } from '../../core/domain.js';

type BriefReport = Pick<DepartmentReport, 'department' | 'projectId' | 'reportId' | 'causationId' | 'summary' | 'decision'>;

type Exploration = {
  question: string;
  title: string;
  stopped_at: number | null;
  stop_reason: string | null;
  finished_at: number | null;
  wait_reason: string | null;
  attempt_state: 'queued' | 'claimed' | 'running' | 'unknown' | null;
  needs_decision: number;
  conclusion: string | null;
  disposition: 'discarded' | 'parked' | 'converted' | null;
};

function short(text: string, limit: number) {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > limit ? line.slice(0, limit - 1) + '…' : line;
}

const testLabel = /^【(?:测试|验收)(?:[：:\s][^】]*)?】\s*/;

function explorationSummary(row: Exploration, test: boolean, needsDecision: boolean) {
  const question = short((row.question.trim().replace(testLabel, '') || row.question).split(/[？?。\r\n]/, 1)[0], 112);
  const label = test ? '【验收】' : '【研究】';
  if (row.stopped_at !== null) {
    const reason = row.stop_reason === 'deadline' ? '到期停止'
      : row.stop_reason === 'budget_limit' ? '预算用尽，已停止'
      : row.stop_reason === 'attempt_limit' ? '已用完执行次数'
      : row.stop_reason === 'prototype_failed' ? '原型验证失败，已停止'
      : row.stop_reason === 'parked' ? '已暂放'
      : row.stop_reason === 'discarded' ? '已取消'
      : row.stop_reason === 'authorization_changed' ? '授权已变化，已停止'
      : row.stop_reason === 'superseded_by_new_exploration' ? '已由新一轮探索接替'
      : '已停止';
    return label + question + '：' + reason + (row.finished_at === null ? '，未完成' : '，已有结论')
      + (row.attempt_state === 'running' || row.attempt_state === 'unknown' ? '；执行仍待核对，无需你处理' : '；无需你处理');
  }
  if (row.finished_at !== null) {
    const conclusion = row.conclusion ? short(row.conclusion, 80) : '';
    const disposition = row.disposition === 'discarded' ? '，工单已关闭'
      : row.disposition === 'parked' ? '，已暂放' : row.disposition === 'converted' ? '，已转成项目' : '';
    return label + question + (test ? '：已完成' : '：已有研究结论') + disposition
      + (needsDecision ? '；请在实验室决定下一步' : '；无需你处理')
      + (conclusion ? '。结论：' + conclusion : '');
  }
  const status = row.wait_reason === 'execution_unknown' || row.attempt_state === 'unknown' ? '正在核对上一轮执行'
    : row.wait_reason === 'lab_weekly_budget' || row.wait_reason === 'project_or_portfolio_budget' ? '等待可用预算'
    : row.wait_reason === 'lab_capacity' ? '等待空闲执行名额'
    : row.wait_reason === 'project_paused' ? '项目已暂停'
    : row.wait_reason ? '暂未继续，原因见实验室'
    : row.attempt_state === 'running' ? '研究进行中'
    : row.attempt_state === 'queued' || row.attempt_state === 'claimed' ? '已接单，等待开工'
    : '尚未结清';
  return label + question + '：' + status + '；目前无需你处理';
}

function isExplorationReport(report: BriefReport): report is BriefReport & { causationId: string } {
  return report.department === 'lab' && !report.decision && report.reportId.startsWith('idea-report-event-') && typeof report.causationId === 'string' && report.causationId.length > 0;
}

/** The scheduler reserves room for terminal Lab updates before the general report cap can hide them. */
export function labBriefSettlementLookup(db: DatabaseSync, ownerId: string) {
  const lookup = db.prepare(`SELECT max(coalesce(stopped_at,0),coalesce(finished_at,0)) AS at
    FROM idea_explorations WHERE owner_id=? AND project_id=? AND id=?`);
  const times = new Map<string, number | null>();
  return (report: BriefReport): number | null => {
    if (!isExplorationReport(report)) return null;
    const key = JSON.stringify([report.projectId,report.causationId]);
    if (times.has(key)) return times.get(key) ?? null;
    const at = Number(lookup.get(ownerId,report.projectId,report.causationId)?.at) || null;
    times.set(key,at);
    return at;
  };
}

/** Fold lifecycle reports into the current state of the exact exploration. This is a
 * rendering projection: leave stored reports, decisions and execution receipts intact. */
export function labBriefLines(db: DatabaseSync, ownerId: string, reports: readonly BriefReport[]) {
  const find = db.prepare(`SELECT x.question,p.title,x.stopped_at,x.stop_reason,x.finished_at,x.wait_reason,
    (SELECT d.state FROM idea_exploration_attempts a JOIN dispatches d
      ON d.owner_id=a.owner_id AND d.project_id=x.project_id AND d.id=a.dispatch_id
      WHERE a.owner_id=x.owner_id AND a.exploration_id=x.id AND d.state IN ('queued','claimed','running','unknown')
      ORDER BY CASE WHEN d.state IN ('running','unknown') THEN 0 ELSE 1 END,a.rowid DESC LIMIT 1) AS attempt_state,
    EXISTS(SELECT 1 FROM ideas i JOIN idea_reports r ON r.owner_id=i.owner_id AND r.idea_id=i.id AND r.id=i.latest_report_id
      WHERE i.owner_id=x.owner_id AND i.id=x.idea_id AND i.state='proposed' AND r.exploration_id=x.id) AS needs_decision,
    (SELECT i.state FROM ideas i WHERE i.owner_id=x.owner_id AND i.id=x.idea_id
      AND i.state IN ('discarded','parked','converted') AND NOT EXISTS (
        SELECT 1 FROM idea_explorations newer WHERE newer.owner_id=x.owner_id AND newer.idea_id=x.idea_id
          AND (newer.created_at>x.created_at OR (newer.created_at=x.created_at AND newer.rowid>x.rowid)))) AS disposition,
    (SELECT json_extract(r.body,'$.summary') FROM idea_reports r
      WHERE r.owner_id=x.owner_id AND r.idea_id=x.idea_id AND r.exploration_id=x.id ORDER BY r.revision DESC LIMIT 1) AS conclusion
    FROM idea_explorations x JOIN projects p ON p.owner_id=x.owner_id AND p.id=x.project_id
    WHERE x.owner_id=? AND x.project_id=? AND x.id=?`);
  const seen = new Set<string>();
  return reports.flatMap(report => {
    if (isExplorationReport(report)) {
      // A report from another project must not deduplicate or reveal this run.
      const key = JSON.stringify([report.projectId, report.causationId]);
      if (seen.has(key)) return [];
      const row = find.get(ownerId, report.projectId, report.causationId) as Exploration | undefined;
      if (row) {
        seen.add(key);
        const test = testLabel.test(row.title.trim()) || testLabel.test(row.question.trim());
        const needsDecision = !test && row.stopped_at === null && row.finished_at !== null && Boolean(row.needs_decision);
        return [{ summary: explorationSummary(row, test, needsDecision), lab: true, needsDecision }];
      }
    }
    return [{ summary: report.summary, lab: false, needsDecision: false }];
  });
}

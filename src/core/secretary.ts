import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { labBriefSettlementLookup } from '../business/lab/index.js';
import type { DepartmentReport, ProjectDirective, ProjectScope } from './domain.js';
import { attentionCount, formatter, isQuiet, localTime } from './owner-attention.js';
import type { AttentionPolicy } from './owner-attention.js';
import { issueView } from './issue-status.js';
import { currentOperationsSummary, productOperationsFact, productOperationsMaxAge } from './product-operations-snapshot.js';

const defaultMorning = 8 * 60 + 30;
const defaultEvening = 21 * 60;
const defaultAttentionLimit = 3;
const reportOrder = { decision: 0, risk: 1, blocked: 2, stalled: 3, review: 3, result: 4, accepted: 5 };
const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');

type ReportRow = { sequence: number; report_id: string; body: string; fact_digest: string; received_at: number;
  delivered_at: number | null; reminded_at: number | null; superseded_at: number | null; replied: number; version: number };
type ReportState = 'open' | 'expired' | 'answered' | 'superseded' | 'informational';
type DirectiveReceipt = ProjectDirective & { directiveId: string; projectId: string; decidedAt: number; optionLabel?: string };
type FeedKind = 'immediate' | 'morning' | 'evening' | 'directive';
type FeedRow = { sequence: number; kind: FeedKind; createdAt: number; localDay: string | null; body: string };

const reportBody = (row: ReportRow): DepartmentReport => JSON.parse(row.body) as DepartmentReport;
const withContext = `SELECT r.*, p.version, EXISTS(SELECT 1 FROM project_directives d
    WHERE d.owner_id=r.owner_id AND d.source_report_id=r.report_id) AS replied
  FROM department_reports r JOIN projects p ON p.owner_id=r.owner_id AND p.id=r.project_id`;
const isVisible = `r.superseded_at IS NULL AND NOT EXISTS (SELECT 1 FROM project_department x
  WHERE x.owner_id=r.owner_id AND x.project_id=r.project_id AND x.stopped_at IS NOT NULL)`;

export function projectDepartment(db: DatabaseSync, { ownerId, projectId }: ProjectScope) {
  const row = db.prepare(`SELECT department,stopped_at AS stoppedAt,pause_until AS pauseUntil FROM project_department
    WHERE owner_id=? AND project_id=?`).get(ownerId, projectId);
  return row as { department: DepartmentReport['department'] | null; stoppedAt: number | null; pauseUntil: number | null } | undefined;
}

export const defaultOwnerTitle = '老板';
export const ownerTitleLimit = 12;

/** What the secretary calls the Owner. Page labels always name his role, 老板, whatever this is. */
export function ownerTitle(db: DatabaseSync, ownerId: string) {
  const row = db.prepare('SELECT title FROM owner_title WHERE owner_id=?').get(ownerId);
  return row ? String(row.title) : defaultOwnerTitle;
}

/** Saves the Owner's chosen title; an empty one goes back to the default. */
export function setOwnerTitle(db: DatabaseSync, ownerId: string, title: string | null, now: number) {
  const value = title?.trim() ?? '';
  if (!value || value === defaultOwnerTitle) db.prepare('DELETE FROM owner_title WHERE owner_id=?').run(ownerId);
  else db.prepare(`INSERT INTO owner_title VALUES (?, ?, ?)
    ON CONFLICT(owner_id) DO UPDATE SET title=excluded.title, updated_at=excluded.updated_at`).run(ownerId, value, now);
  return ownerTitle(db, ownerId);
}

export function secretarySchedule(db: DatabaseSync, ownerId: string) {
  const policy = db.prepare('SELECT * FROM owner_attention_policies WHERE owner_id=?').get(ownerId) as AttentionPolicy | undefined;
  const times = db.prepare('SELECT morning_minute,evening_minute FROM secretary_preferences WHERE owner_id=?').get(ownerId);
  const timeZone = policy?.time_zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  return {
    timeZone, morningMinute: Number(times?.morning_minute ?? defaultMorning), eveningMinute: Number(times?.evening_minute ?? defaultEvening),
    policy: policy ?? { owner_id: ownerId, interval_ms: 60_000, time_zone: timeZone, quiet_start: null, quiet_end: null,
      daily_limit: defaultAttentionLimit, max_decisions: 50 },
  };
}

function addReportDelivery(db: DatabaseSync, ownerId: string, kind: Exclude<FeedKind, 'directive'>, day: string | null, rows: Pick<ReportRow, 'sequence'>[], now: number) {
  db.prepare('INSERT INTO secretary_feed(owner_id,kind,created_at,local_day,body) VALUES (?,?,?,?,?)')
    .run(ownerId, kind, now, day, JSON.stringify(rows.map(row => row.sequence)));
  const mark = db.prepare(`UPDATE department_reports SET delivered_at=coalesce(delivered_at,?),
    reminded_at=CASE WHEN json_extract(body,'$.decision.expiresAt')<=? THEN coalesce(reminded_at,?) ELSE reminded_at END
    WHERE sequence=?`);
  for (const row of rows) mark.run(now, now, now, row.sequence);
}

export function recordDepartmentReport(db: DatabaseSync, scope: ProjectScope, report: DepartmentReport, now: number) {
  const { ownerId, projectId } = scope;
  const { reportId, createdAt, causationId, factKey, department, ...content } = report;
  const normalized = { ...report, evidenceRefs: [...new Set(report.evidenceRefs)].sort() };
  const receiptDigest = hash(normalized);
  const existing = db.prepare(`SELECT receipt.digest,r.report_id FROM department_report_receipts receipt
    JOIN department_reports r ON r.sequence=receipt.report_sequence
    WHERE receipt.owner_id=? AND receipt.report_id=?`).get(ownerId, reportId);
  if (existing) return existing.digest === receiptDigest
    ? { status: 'duplicate' as const, reportId: String(existing.report_id) }
    : { status: 'denied' as const, reason: 'report_identity_conflict' };
  if (!db.prepare('SELECT 1 FROM projects WHERE owner_id=? AND id=?').get(ownerId, projectId)) {
    return { status: 'denied' as const, reason: 'project_not_found' };
  }
  const assignment = projectDepartment(db, scope);
  // 运营部 runs a product but 研发部 fixes it, so engineering may report on a business project.
  const accepted = assignment?.department === department || (assignment?.department === 'business' && department === 'engineering');
  if (assignment?.stoppedAt != null || (assignment?.department && !accepted)) {
    return { status: 'denied' as const, reason: assignment.stoppedAt != null ? 'project_stopped' : 'department_mismatch' };
  }
  if (createdAt > now || (report.decision && report.decision.expiresAt <= createdAt)) {
    return { status: 'denied' as const, reason: 'invalid_report_time' };
  }
  const decision = report.decision && { ...report.decision, expiresAt: undefined };
  const factDigest = hash({ ...content, evidenceRefs: normalized.evidenceRefs, decision });
  const current = db.prepare(`${withContext} WHERE r.owner_id=? AND r.project_id=? AND r.department=? AND r.fact_key=?
    AND r.superseded_at IS NULL`).get(ownerId, projectId, department, factKey) as ReportRow | undefined;
  const saveReceipt = db.prepare('INSERT INTO department_report_receipts VALUES (?,?,?,?)');
  if (current?.fact_digest === factDigest) {
    saveReceipt.run(ownerId, reportId, receiptDigest, current.sequence);
    return { status: 'duplicate' as const, reportId: current.report_id };
  }
  if (current && createdAt < reportBody(current).createdAt) return { status: 'denied' as const, reason: 'stale_report' };
  db.prepare(`INSERT INTO project_department(owner_id,project_id,department) VALUES (?,?,?)
    ON CONFLICT(owner_id,project_id) DO UPDATE SET department=coalesce(project_department.department,excluded.department)`)
    .run(ownerId, projectId, department);
  if (current) db.prepare('UPDATE department_reports SET superseded_at=? WHERE sequence=?').run(now, current.sequence);
  const saved = db.prepare(`INSERT INTO department_reports(owner_id,project_id,report_id,department,fact_key,fact_digest,received_at,body)
    VALUES (?,?,?,?,?,?,?,?) RETURNING sequence`).get(ownerId, projectId, reportId, department, factKey, factDigest, now, JSON.stringify(normalized));
  const sequence = Number(saved!.sequence);
  saveReceipt.run(ownerId, reportId, receiptDigest, sequence);
  if (report.urgency === 'now' && (!report.decision || report.decision.expiresAt > now)) {
    const schedule = secretarySchedule(db, ownerId);
    const format = formatter(schedule.timeZone);
    const local = localTime(format, now);
    if (!isQuiet(schedule.policy, local.minute) && attentionCount(db, ownerId, now, format, local.day) < schedule.policy.daily_limit) {
      addReportDelivery(db, ownerId, 'immediate', null, [{ sequence }], now);
    }
  }
  return { status: 'recorded' as const, reportId };
}

function reportView(row: ReportRow, now: number) {
  const report = reportBody(row);
  if (report.productOperations)
    report.summary = currentOperationsSummary(report.productOperations, report.summary, now);
  const state: ReportState = row.superseded_at !== null ? 'superseded' : !report.decision ? 'informational'
    : row.replied ? 'answered' : report.decision.expiresAt <= now ? 'expired' : 'open';
  return { ...report, sequence: row.sequence, state, projectVersion: row.version };
}

// Every round of WeChat topics still current, newest first, with the option the Owner chose if any; the 选题 page
// shows any day, not only what the recent feed still carries.
export function topicRounds(db: DatabaseSync, ownerId: string, now: number, limit = 120) {
  return (db.prepare(`SELECT r.*, p.version, EXISTS(SELECT 1 FROM project_directives d
      WHERE d.owner_id=r.owner_id AND d.source_report_id=r.report_id) AS replied,
    (SELECT json_extract(c.payload,'$.optionId') FROM project_directives c
      WHERE c.owner_id=r.owner_id AND c.source_report_id=r.report_id AND c.kind='choose' ORDER BY c.rowid DESC LIMIT 1) AS chosen_option
    FROM department_reports r JOIN projects p ON p.owner_id=r.owner_id AND p.id=r.project_id
    WHERE r.owner_id=? AND r.department='operations' AND r.fact_key LIKE 'wechat-topics-%' AND r.superseded_at IS NULL
    ORDER BY r.sequence DESC LIMIT ?`).all(ownerId, limit) as unknown as (ReportRow & { chosen_option: string | null })[])
    .map(row => {
      const view = reportView(row, now);
      // Candidates not chosen yet are 内容创作部 Backlog; a chosen topic's status is its draft's.
      return { ...view, chosenOptionId: row.chosen_option ?? null,
        ...(view.state === 'open' ? issueView('backlog', '选题候选，待你选') : view.state === 'expired' ? issueView('cancelled', '过期没选') : {}) };
    });
}

export function departmentReports(db: DatabaseSync, ownerId: string, after: number, limit: number, now: number) {
  return (db.prepare(`${withContext} WHERE r.owner_id=? AND r.sequence>? ORDER BY r.sequence LIMIT ?`)
    .all(ownerId, after, limit) as unknown as ReportRow[]).map(row => reportView(row, now));
}

export function validateDirective(db: DatabaseSync, scope: ProjectScope, directive: ProjectDirective, now: number) {
  const { ownerId, projectId } = scope;
  if ('expiresAt' in directive && directive.expiresAt !== undefined && directive.expiresAt <= now) return 'directive_expired';
  if (projectDepartment(db, scope)?.stoppedAt != null && directive.kind !== 'continue') return 'project_stopped';
  if (!directive.sourceReportId) return;
  const source = db.prepare(`${withContext} WHERE r.owner_id=? AND r.project_id=? AND r.report_id=? AND ${isVisible}`)
    .get(ownerId, projectId, directive.sourceReportId) as ReportRow | undefined;
  if (!source || source.replied) return 'source_report_not_current';
  const decision = reportBody(source).decision;
  if (decision && decision.expiresAt <= now) return 'report_decision_expired';
  if (directive.kind === 'choose' && !decision?.options.some(option => option.id === directive.payload.optionId)) return 'unknown_report_option';
}

export function recordDirective(db: DatabaseSync, scope: ProjectScope, directiveId: string, directive: ProjectDirective, now: number) {
  const { ownerId, projectId } = scope;
  const expiresAt = 'expiresAt' in directive ? directive.expiresAt ?? null : null;
  db.prepare('INSERT INTO project_directives VALUES (?,?,?,?,?,?,?,?)')
    .run(ownerId, projectId, directiveId, directive.kind, JSON.stringify(directive.payload), now, directive.sourceReportId ?? null, expiresAt);
  const receipt: DirectiveReceipt = { ...directive, directiveId, projectId, decidedAt: now };
  if (directive.kind === 'choose') {
    const row = db.prepare('SELECT body FROM department_reports WHERE owner_id=? AND report_id=?')
      .get(ownerId, directive.sourceReportId) as Pick<ReportRow, 'body'>;
    const report = JSON.parse(row.body) as DepartmentReport;
    receipt.optionLabel = report.decision?.options.find(option => option.id === directive.payload.optionId)?.label;
  }
  db.prepare("INSERT INTO secretary_feed(owner_id,kind,created_at,body) VALUES (?,'directive',?,?)")
    .run(ownerId, now, JSON.stringify(receipt));
}

export function projectDirectives(db: DatabaseSync, { ownerId, projectId }: ProjectScope) {
  return db.prepare(`SELECT directive_id AS directiveId,project_id AS projectId,kind,payload,decided_at AS decidedAt,
    source_report_id AS sourceReportId,expires_at AS expiresAt FROM project_directives WHERE owner_id=? AND project_id=?
    ORDER BY decided_at,rowid`).all(ownerId, projectId).map(row => ({ ...row, payload: JSON.parse(String(row.payload)) }));
}

// A fresh observation remains on the product page, but should not consume the owner's attention twice.
const operationsReport = `r.department='business' AND r.fact_key='${productOperationsFact}'`;
const eligibleForBrief = `${isVisible} AND (NOT (${operationsReport}) OR
  (json_extract(r.body,'$.productOperationsCoveredBy') IS NULL AND json_extract(r.body,'$.productOperations.capturedAt')>=?
  AND EXISTS(SELECT 1 FROM projects p WHERE p.owner_id=r.owner_id AND p.id=r.project_id AND p.state='active')))`;

export function produceSecretaryBriefs(db: DatabaseSync, now: number): boolean {
  const oldest = now - productOperationsMaxAge;
  const owners = db.prepare(`SELECT DISTINCT r.owner_id FROM department_reports r WHERE ${eligibleForBrief}
    AND (r.delivered_at IS NULL OR (r.reminded_at IS NULL AND json_extract(r.body,'$.decision.expiresAt')<=?
      AND NOT EXISTS (SELECT 1 FROM project_directives d WHERE d.owner_id=r.owner_id AND d.source_report_id=r.report_id)))`).all(oldest, now);
  let produced = false;
  for (const row of owners) {
    const ownerId = String(row.owner_id);
    const schedule = secretarySchedule(db, ownerId);
    const format = formatter(schedule.timeZone);
    const local = localTime(format, now);
    if (isQuiet(schedule.policy, local.minute)) continue;
    const slots = [['morning', schedule.morningMinute], ['evening', schedule.eveningMinute]] as const;
    for (const [kind, minute] of slots) {
      if (local.minute < minute || db.prepare('SELECT 1 FROM secretary_feed WHERE owner_id=? AND kind=? AND local_day=?').get(ownerId, kind, local.day)) continue;
      const rows = db.prepare(`${withContext} WHERE r.owner_id=? AND ${eligibleForBrief} AND
        (r.delivered_at IS NULL OR (?='morning' AND r.reminded_at IS NULL AND json_extract(r.body,'$.decision.expiresAt')<=?
          AND NOT EXISTS (SELECT 1 FROM project_directives d WHERE d.owner_id=r.owner_id AND d.source_report_id=r.report_id)))
        ORDER BY CASE WHEN json_type(r.body,'$.decision')='object' THEN 0
          WHEN json_extract(r.body,'$.kind')='risk' THEN 1 WHEN json_extract(r.body,'$.kind')='blocked' THEN 2
          WHEN json_extract(r.body,'$.kind')='stalled' THEN 3 ELSE 4 END,r.sequence`)
        .all(ownerId, oldest, kind, now) as unknown as ReportRow[];
      let decisions = 0, regularReports = 0;
      const settledAt = labBriefSettlementLookup(db, ownerId);
      const selected: ReportRow[] = [];
      for (const report of rows) {
        const received = localTime(format, report.received_at);
        if (received.day === local.day && received.minute > minute) continue;
        const body = reportBody(report);
        if (body.decision && !report.replied && ++decisions > schedule.policy.max_decisions) continue;
        const at = settledAt(body);
        // Today's settled Lab runs don't consume the general allotment. Keep all of a run's
        // eligible reports together so the renderer can fold and deliver them once.
        const settled = at === null ? null : localTime(format, at);
        if (settled?.day !== local.day || settled.minute > minute) {
          if (regularReports >= 50) continue;
          regularReports++;
        }
        selected.push(report);
      }
      if (!selected.length) continue;
      addReportDelivery(db, ownerId, kind, local.day, selected, now);
      produced = true;
    }
  }
  return produced;
}

export function secretaryFeed(db: DatabaseSync, ownerId: string, after: number, limit: number, now: number, recent = false) {
  const { policy, ...schedule } = secretarySchedule(db, ownerId);
  const rows = db.prepare(`SELECT sequence,kind,created_at AS createdAt,local_day AS localDay,body
    FROM secretary_feed WHERE owner_id=? AND sequence>? ORDER BY sequence ${recent ? 'DESC' : 'ASC'} LIMIT ?`)
    .all(ownerId, after, limit) as unknown as FeedRow[];
  if (recent) rows.reverse();
  // Keep an already issued digest readable while a refresh covers the same signal. Never rewrite the
  // numbers in that digest, or revive it after an actual change, handover or stop.
  const liveRows = db.prepare(`${withContext} WHERE r.owner_id=? AND r.sequence IN (SELECT value FROM json_each(?))
    AND ((${isVisible}) OR (${operationsReport} AND EXISTS (SELECT 1 FROM department_reports latest
      WHERE latest.owner_id=r.owner_id AND latest.project_id=r.project_id AND latest.department=r.department
        AND latest.fact_key=r.fact_key AND latest.superseded_at IS NULL
        AND json_extract(latest.body,'$.productOperationsCoveredBy')=r.report_id)))`);
  // A proactive notification is constrained by the attention policy. Opening the workbench is an Owner read:
  // its actionable inbox must include decisions that have not been announced yet, without marking them delivered.
  // Keep the incremental feed contract restricted to already-announced decisions for non-workbench consumers.
  const pendingFilter = `WHERE r.owner_id=? AND ${isVisible} ${recent ? '' : 'AND r.delivered_at IS NOT NULL'}
    AND json_extract(r.body,'$.decision.expiresAt')>?
    AND NOT EXISTS(SELECT 1 FROM project_directives d WHERE d.owner_id=r.owner_id AND d.source_report_id=r.report_id)`;
  const entries = rows.map(({ body, ...row }) => row.kind === 'directive'
    ? { ...row, directive: JSON.parse(body) as DirectiveReceipt }
    : { ...row, reports: (liveRows.all(ownerId, body) as unknown as ReportRow[]).map(report => reportView(report, now))
      .sort((a, b) => (a.decision ? 0 : reportOrder[a.kind]) - (b.decision ? 0 : reportOrder[b.kind]) || a.sequence - b.sequence) });
  if (recent) {
    // Only the history is bounded. olderPending also contains unannounced decisions (deliveredAt=null), and has
    // no LIMIT: a new batch of feed entries must not hide an older unanswered decision or a new quiet-hours request.
    const pending = db.prepare(`${withContext} ${pendingFilter} ORDER BY coalesce(r.delivered_at,r.received_at),r.sequence`)
      .all(ownerId, now) as unknown as ReportRow[];
    const visible = new Set(entries.flatMap(entry => 'reports' in entry ? entry.reports.map(report => report.reportId) : []));
    const olderPending = pending.filter(report => !visible.has(report.report_id))
      .map(report => ({ ...reportView(report, now), deliveredAt: report.delivered_at }));
    return { schedule, pendingCount: pending.length, entries, olderPending };
  }
  const pendingCount = Number(db.prepare(`SELECT count(*) AS count FROM department_reports r ${pendingFilter}`).get(ownerId, now)?.count);
  return { schedule, pendingCount, entries };
}

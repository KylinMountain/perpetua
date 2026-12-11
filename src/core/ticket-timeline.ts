import { confirmedNativeActivitySql } from './execution-protocol.js';
import type { DatabaseSync } from 'node:sqlite';
import { engineeringIssueStatus, issueStatusLabels, type IssueStatus } from './issue-status.js';

// 工单状态时间线 (docs/adr/005-ticket-status-timeline.md). A ticket keeps its current state in the department record;
// this table is the append-only account of how it got there. Status actions (a note he added, "先别收尾") use the
// same stream so the ticket page has one story, not a second one beside the reports.

export type TicketActor = 'owner' | 'secretary' | 'employee' | 'system';
export type TicketTimelineKind = 'status' | 'note' | 'keep_open' | 'backfill';

export type TicketTimelineEvent = {
  id: number; ticketKey: string; kind: TicketTimelineKind;
  from: IssueStatus | null; to: IssueStatus | null; actor: TicketActor;
  reason: string | null; reportId: string | null; attempt: number | null;
  prNumber: number | null; prRepo: string | null; at: number;
  backfilled: boolean; historyMissing: boolean;
};

export type TicketTimelineInput = {
  ticketKey: string; kind?: TicketTimelineKind;
  from?: string | null; to?: string | null; actor: TicketActor;
  reason?: string | null; reportId?: string | null; attempt?: number | null;
  prNumber?: number | null; prRepo?: string | null; at?: number;
  dedupeKey?: string; backfilled?: boolean; historyMissing?: boolean;
};

const statuses = new Set<string>(Object.keys(issueStatusLabels));

/** An internal engineering state (queued/running/awaiting_*) mapped onto the seven states he sees. */
export function ticketStatusOf(state: string | null | undefined): IssueStatus | null {
  if (!state) return null;
  if (statuses.has(state)) return state as IssueStatus;
  return engineeringIssueStatus(state).status;
}

type BackfillCandidate = {
  at: number; kind: TicketTimelineKind; from: IssueStatus | null; to: IssueStatus | null; actor: TicketActor;
  reason: string | null; reportId: string | null; attempt: number | null; prNumber: number | null; prRepo: string | null;
  historyMissing: boolean;
};

export class TicketTimeline {
  constructor(private db: DatabaseSync, private owner: string, private now: () => number = Date.now) {}

  /** Appends one event. A status event that does not change the seven-state status is not written. */
  record(input: TicketTimelineInput) {
    const kind = input.kind ?? 'status';
    const from = ticketStatusOf(input.from ?? null);
    const to = ticketStatusOf(input.to ?? null);
    if (kind === 'status' && from === to) return undefined;
    if (kind === 'status' && to === null) return undefined;
    const at = input.at ?? this.now();
    const result = this.db.prepare(`INSERT OR IGNORE INTO ticket_status_events
      (owner_id,ticket_key,kind,from_status,to_status,actor,reason,report_id,attempt,pr_number,pr_repo,created_at,backfilled,history_missing,dedupe_key)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(this.owner, input.ticketKey, kind, from, to, input.actor,
      input.reason?.slice(0, 4000) ?? null, input.reportId ?? null, input.attempt ?? null, input.prNumber ?? null,
      input.prRepo?.slice(0, 300) ?? null, at, input.backfilled ? 1 : 0, input.historyMissing ? 1 : 0,
      input.dedupeKey ?? null);
    return result.changes ? Number(result.lastInsertRowid) : undefined;
  }

  list(ticketKey: string): TicketTimelineEvent[] {
    return this.db.prepare(`SELECT t.*,a.operation_id AS managed_operation,
        ${confirmedNativeActivitySql('a.owner_id','a.operation_id')} AS native_started_at
      FROM ticket_status_events t LEFT JOIN execution_attempts a ON a.owner_id=t.owner_id
        AND a.operation_id='engineering:'||t.report_id||':'||t.attempt
      WHERE t.owner_id=? AND t.ticket_key=? ORDER BY t.created_at,t.id`)
      .all(this.owner,ticketKey).map(row=>{
        // Prior writers logged “第 N 轮开始” at launch registration. Preserve that historical fact
        // in place without presenting it as a proved start. Genuine native activity follows its own clock.
        const oldClaim=!!(row.managed_operation && row.native_started_at===null && row.kind==='status'
          && row.actor==='employee' && row.to_status==='in_progress' && /^第 \d+ 轮开始/.test(String(row.reason??'')));
        return {
        id:Number(row.id),ticketKey:String(row.ticket_key),kind:oldClaim?'backfill':row.kind as TicketTimelineKind,
        from:oldClaim||row.from_status===null?null:row.from_status as IssueStatus,
        to:oldClaim||row.to_status===null?null:row.to_status as IssueStatus,
        actor:row.actor as TicketActor,reason:oldClaim?'登记了启动，实际开工时间未核实':row.reason===null?null:String(row.reason),
        reportId: row.report_id === null ? null : String(row.report_id),
        attempt: row.attempt === null ? null : Number(row.attempt),
        prNumber: row.pr_number === null ? null : Number(row.pr_number),
        prRepo: row.pr_repo === null ? null : String(row.pr_repo),
        at:Number(row.created_at),backfilled:oldClaim||Number(row.backfilled)===1,historyMissing:oldClaim||Number(row.history_missing)===1,
        };
      });
  }

  /** One pass over engineering tickets that have no events yet. Existing work is reconstructed from its attempts,
   * hand-back reports, requeue history and PRs; anything that cannot be dated is marked 历史缺失 rather than guessed. */
  backfill() {
    const tickets = this.db.prepare(`SELECT t.key,t.record_id,t.created_at,j.state AS job_state,j.detail AS job_detail,
        j.finished_at,j.cancel_requested_at,j.closed_by,j.attempt
      FROM tickets t JOIN engineering_delivery j ON j.owner_id=t.owner_id AND j.report_id=t.record_id
      WHERE t.owner_id=? AND t.record_kind='engineering'
        AND NOT EXISTS (SELECT 1 FROM ticket_status_events e WHERE e.owner_id=t.owner_id AND e.ticket_key=t.key)
      ORDER BY t.created_at,t.key`).all(this.owner);
    let written = 0;
    for (const ticket of tickets) written += this.backfillTicket(ticket);
    return written;
  }

  private backfillTicket(ticket: Record<string, unknown>) {
    const key = String(ticket.key), reportId = String(ticket.record_id), createdAt = Number(ticket.created_at);
    const jobState = String(ticket.job_state);
    let current = ticketStatusOf(jobState)!;
    const candidate: BackfillCandidate[] = [];
    const add = (event: BackfillCandidate) => candidate.push(event);

    const attempts = this.db.prepare(`SELECT d.attempt,d.started_at,d.finished_at,a.operation_id AS managed_operation,
      ${confirmedNativeActivitySql('d.owner_id','a.operation_id')} AS native_started_at
      FROM engineering_delivery_attempts d LEFT JOIN execution_attempts a ON a.owner_id=d.owner_id
        AND a.operation_id='engineering:'||d.report_id||':'||d.attempt
      WHERE d.owner_id=? AND d.report_id=? ORDER BY d.attempt`).all(this.owner,reportId) as unknown as Array<{
        attempt:number;started_at:number;finished_at:number|null;managed_operation:string|null;native_started_at:number|null}>;
    if (jobState==='running' && attempts.at(-1)?.managed_operation && attempts.at(-1)?.native_started_at===null)
      current='todo';
    const history = this.db.prepare(`SELECT attempt,evidence,finished_at FROM engineering_attempt_history
      WHERE owner_id=? AND report_id=? ORDER BY attempt`).all(this.owner, reportId) as unknown as Array<{
        attempt: number; evidence: string | null; finished_at: number | null }>;
    const reports = this.db.prepare(`SELECT report_id,received_at,json_extract(body,'$.kind') AS kind,json_extract(body,'$.summary') AS summary
      FROM department_reports WHERE owner_id=? AND (json_extract(body,'$.causationId')=? OR report_id LIKE ? OR report_id LIKE ? OR report_id LIKE ?
        OR report_id LIKE ?)
      ORDER BY received_at,sequence`).all(this.owner, reportId, 'delivery-' + reportId + '%', 'closed-' + reportId + '%', 'merged-' + reportId + '%',
        'revise-' + reportId + '-%') as unknown as Array<{
        report_id: string; received_at: number; kind: string | null; summary: string | null }>;
    // Receipt ids carry the attempt they belong to; the first attempt's has no suffix.
    const receipt = (kind: string, attempt: number) => kind + '-' + reportId + (attempt === 1 ? '' : '-' + attempt);
    const reportFor = (attempt: number) => reports.find(report => report.report_id === receipt('delivery', attempt));
    const outcomeOf = (kind: string | null) => kind === 'blocked' ? 'blocked' as const : kind === 'result' ? 'done' as const
      : kind === 'review' ? 'in_review' as const : null;

    // The ticket started as Backlog only when it was opened parked; any attempt means it had reached Todo.
    let initial: IssueStatus | null = null;
    if (attempts.length) {
      initial = 'todo';
      add({ at: createdAt, kind: 'status', from: null, to: 'todo', actor: 'secretary', reason: '开单', reportId: null,
        attempt: null, prNumber: null, prRepo: null, historyMissing: false });
    } else if (jobState === 'backlog' || jobState === 'offered') {
      initial = 'backlog';
      add({ at: createdAt, kind: 'status', from: null, to: 'backlog', actor: 'secretary',
        reason: jobState === 'offered' ? '等你批准' : '先放着', reportId: null, attempt: null, prNumber: null, prRepo: null,
        historyMissing: false });
    } else {
      add({ at: createdAt, kind: 'backfill', from: null, to: null, actor: 'secretary',
        reason: '历史缺失：开单时的状态没有留下记录', reportId: null, attempt: null, prNumber: null, prRepo: null, historyMissing: true });
    }

    // Each attempt is its own pass Todo → In Progress, then the hand-back report that ended it. The sources are read
    // independently: an attempt may have been requeued while it still ran, so one running cursor across both tables
    // would go backwards and produce transitions that never happened.
    const startOf = new Map<number, number>();
    for (const attempt of attempts) {
      const number = Number(attempt.attempt);
      const startedAt=attempt.native_started_at??(attempt.managed_operation?null:attempt.started_at);
      if (startedAt!==null) {
        startOf.set(number, startedAt);
        add({ at:startedAt,kind:'status',from:'todo',to:'in_progress',actor:'employee',
          reason:'第 '+number+' 轮开始',reportId,attempt:number,prNumber:null,prRepo:null,historyMissing:false });
      }
      const report = reportFor(number);
      const outcome = report ? outcomeOf(report.kind) : null;
      if (report && outcome) add({ at: Number(report.received_at), kind: 'status', from: startedAt===null?'todo':'in_progress', to: outcome,
        actor: 'employee', reason: report.summary, reportId: report.report_id, attempt: number, prNumber: null, prRepo: null,
        historyMissing: false });
    }
    for (const prior of history) {
      let saved: { revisionNote?: unknown; from?: unknown } = {};
      try { saved = JSON.parse(String(prior.evidence ?? '{}')); } catch { /* older row */ }
      const before = ticketStatusOf(String(saved.from ?? ''));
      if (!before) continue;
      // The revise receipt was written when he asked for the next attempt. The history row's finished_at is the
      // previous hand-back, which can be days earlier, so it is not used as the time of the request.
      const next = Number(prior.attempt) + 1;
      const revised = reports.find(report => report.report_id === 'revise-' + reportId + '-' + next);
      const startedNext = startOf.get(next);
      const at = revised ? Number(revised.received_at) : startedNext ?? (prior.finished_at !== null ? Number(prior.finished_at) : createdAt);
      add({ at, kind: 'status', from: before, to: 'todo', actor: 'owner',
        reason: String(saved.revisionNote ?? '') || (before === 'done' ? '重开' : '接着做'), reportId,
        attempt: next, prNumber: null, prRepo: null, historyMissing: !revised });
    }

    const ordered = candidate.map((event, index) => ({ event, index })).sort((a, b) => a.event.at - b.event.at || a.index - b.index);
    const last = ordered.at(-1)?.event;
    const previous = last?.to ?? initial;
    const lastAt = last?.at ?? createdAt;
    const merged = this.db.prepare(`SELECT p.number,p.repo,p.merged_at,p.observed_at FROM ticket_pull_requests p
      JOIN tickets t ON t.owner_id=p.owner_id AND t.key=p.ticket_key
      WHERE p.owner_id=? AND p.ticket_key=? AND p.generation=t.generation AND p.excluded_at IS NULL AND p.observed_state='merged'
      ORDER BY coalesce(p.merged_at,p.observed_at)`).all(this.owner, key);

    if (current === 'done') {
      const mergedAt = merged.length ? merged.map(pull => Number(pull.merged_at ?? pull.observed_at)).sort((a, b) => a - b).at(-1)! : null;
      // Only the current attempt's closing: an earlier close before a reopen is a different event.
      const closeReport = reports.find(report => report.report_id === receipt('closed', Number(ticket.attempt)));
      if (ticket.closed_by === 'pull_request' && merged.length) {
        const first = merged[0]!;
        add({ at: mergedAt!, kind: 'status', from: previous === 'done' ? 'in_review' : previous ?? 'in_review', to: 'done', actor: 'system',
          reason: 'PR #' + first.number + ' 已合并，自动收尾', reportId, attempt: Number(ticket.attempt),
          prNumber: Number(first.number), prRepo: String(first.repo), historyMissing: false });
      } else if (closeReport) {
        add({ at: Number(closeReport.received_at), kind: 'status', from: previous === 'done' ? 'in_review' : previous ?? 'in_review',
          to: 'done', actor: 'owner', reason: closeReport.summary ?? '老板看过，完成。', reportId,
          attempt: Number(ticket.attempt), prNumber: null, prRepo: null, historyMissing: false });
      } else {
        add({ at: ticket.finished_at === null ? lastAt : Number(ticket.finished_at), kind: 'status',
          from: previous === 'done' ? 'in_review' : previous ?? 'in_review', to: 'done', actor: 'owner',
          reason: '老板看过，完成（回填）', reportId, attempt: Number(ticket.attempt), prNumber: null, prRepo: null,
          historyMissing: ticket.finished_at === null });
      }
    } else if (current === 'cancelled') {
      add({ at: Number(ticket.finished_at ?? ticket.cancel_requested_at ?? lastAt), kind: 'status',
        from: previous ?? 'in_progress', to: 'cancelled', actor: 'owner', reason: String(ticket.job_detail ?? '') || '不做了',
        reportId, attempt: Number(ticket.attempt), prNumber: null, prRepo: null, historyMissing: ticket.finished_at === null });
    } else if (current === 'backlog') {
      if (previous !== 'backlog') add({ at: Number(ticket.finished_at ?? lastAt), kind: 'backfill', from: previous,
        to: 'backlog', actor: 'owner', reason: '历史缺失：不知道何时放进了 Backlog', reportId, attempt: Number(ticket.attempt),
        prNumber: null, prRepo: null, historyMissing: true });
    } else if (previous !== current) {
      add({ at: ticket.finished_at === null ? lastAt : Number(ticket.finished_at), kind: 'status', from: previous, to: current,
        actor: current === 'in_review' || current === 'blocked' ? 'employee' : 'system',
        reason: String(ticket.job_detail ?? '') || '按现有记录回填', reportId, attempt: Number(ticket.attempt),
        prNumber: null, prRepo: null, historyMissing: ticket.finished_at === null && !ticket.job_detail });
    }

    const seen = new Set<string>();
    const final = candidate.map((event, index) => ({ event, index })).sort((a, b) => a.event.at - b.event.at || a.index - b.index);
    let written = 0;
    for (const [index, item] of final.entries()) {
      const { event } = item;
      const digest = [event.kind, event.at, event.from, event.to, event.attempt, event.reason].join('|');
      if (seen.has(digest)) continue;
      seen.add(digest);
      written += this.record({ ticketKey: key, kind: event.kind, from: event.from, to: event.to, actor: event.actor,
        reason: event.reason, reportId: event.reportId, attempt: event.attempt, prNumber: event.prNumber, prRepo: event.prRepo,
        at: event.at, dedupeKey: 'backfill:' + index + ':' + digest, backfilled: true, historyMissing: event.historyMissing }) ? 1 : 0;
    }
    return written;
  }
}

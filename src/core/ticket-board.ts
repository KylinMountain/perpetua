import type { DatabaseSync } from 'node:sqlite';
import { engineeringIssueStatus, issueView, type IssueStatusView } from './issue-status.js';
import { inactiveEngineeringOffer } from './employee-team.js';
import type { TicketRecordKind } from './tickets.js';

// The 工单 board (docs/29-tickets.md §9): every ticket of every department, each with the status its own
// department record gives it. Nothing here is stored; the board is read from the records each time.

export type BoardCard = IssueStatusView & { key: string; projectId: string; department: string; recordKind: TicketRecordKind;
  recordId: string; ideaId: string | null; title: string; leadEmployeeId: string | null; updatedAt: number;
  canConfirmPublication?: true; pullRequests: Array<{ number: number; state: string; url: string }> };
type DraftView = IssueStatusView & { directiveId: string; canConfirmPublication?: boolean; publicationConfirmedAt?: number | null };
type Sources = { drafts?: DraftView[]; ideas?: Array<{ id: string } & IssueStatusView> };

const closedShown = 40;

export function ticketBoard(db: DatabaseSync, owner: string, sources: Sources, now: number, allClosed = false): BoardCard[] {
  const rows = db.prepare(`SELECT t.key,t.project_id,t.department,t.record_kind,t.record_id,t.title,t.created_at,
      j.state AS engineering_state,j.wait_reason AS engineering_wait,j.employee_id AS engineering_lead,
      coalesce(j.finished_at,(SELECT max(a.started_at) FROM engineering_delivery_attempts a WHERE a.owner_id=j.owner_id AND a.report_id=j.report_id)) AS engineering_at,
      da.author_employee_id AS draft_lead,dj.updated_at AS draft_at,dj.title AS draft_title,
      (SELECT max(l.published_at) FROM article_links l WHERE l.owner_id=t.owner_id AND l.draft_id=t.record_id) AS article_at,
      x.idea_id,x.employee_id AS exploration_lead,x.created_at AS exploration_at,
      (SELECT max(y.created_at) FROM idea_explorations y WHERE y.owner_id=x.owner_id AND y.idea_id=x.idea_id) AS latest_exploration_at
    FROM tickets t
    LEFT JOIN engineering_delivery j ON t.record_kind='engineering' AND j.owner_id=t.owner_id AND j.report_id=t.record_id
    LEFT JOIN department_reports r ON r.owner_id=j.owner_id AND r.report_id=j.report_id
    LEFT JOIN operations_draft_assignments da ON t.record_kind='draft' AND da.owner_id=t.owner_id AND da.draft_id=t.record_id
    LEFT JOIN operations_draft_jobs dj ON t.record_kind='draft' AND dj.owner_id=t.owner_id AND dj.draft_id=t.record_id
    LEFT JOIN idea_explorations x ON t.record_kind='exploration' AND x.owner_id=t.owner_id AND x.id=t.record_id
    WHERE t.owner_id=? AND NOT coalesce((${inactiveEngineeringOffer}),0)`).all(owner, now) as Array<Record<string, string | number | null>>;
  const drafts = new Map((sources.drafts ?? []).map(draft => [draft.directiveId, draft]));
  const ideas = new Map((sources.ideas ?? []).map(idea => [idea.id, idea]));
  const pulls = db.prepare(`SELECT p.number,p.observed_state AS state,p.url FROM ticket_pull_requests p JOIN tickets t
    ON t.owner_id=p.owner_id AND t.key=p.ticket_key WHERE p.owner_id=? AND p.ticket_key=? AND p.generation=t.generation
    AND p.excluded_at IS NULL ORDER BY p.number DESC`);
  const cards = rows.flatMap(row => {
    const kind = row.record_kind as TicketRecordKind;
    const draft = kind === 'draft' ? drafts.get(String(row.record_id)) : undefined;
    let view: IssueStatusView | undefined, lead: unknown = null, at: unknown = null;
    if (kind === 'engineering') {
      if (row.engineering_state === null) return [];
      view = engineeringIssueStatus(String(row.engineering_state), row.engineering_wait == null ? null : String(row.engineering_wait)); lead = row.engineering_lead; at = row.engineering_at;
    } else if (kind === 'draft') {
      // A draft that went out is Done from when it was published or confirmed, which can be long after its last job update.
      view = draft; lead = row.draft_lead;
      at = Math.max(Number(draft?.publicationConfirmedAt ?? 0), Number(row.draft_at ?? 0), Number(row.article_at ?? 0)) || null;
    } else {
      // An idea's status belongs to its newest research; earlier research on it is finished.
      const idea = row.idea_id === null ? undefined : ideas.get(String(row.idea_id));
      view = row.exploration_at === row.latest_exploration_at ? idea : issueView('done', '之后又研究过');
      lead = row.exploration_lead; at = row.exploration_at;
    }
    if (!view) return [];
    const { status, statusLabel, statusNote } = view;
    return [{ status, statusLabel, ...(statusNote ? { statusNote } : {}), ...(draft?.canConfirmPublication ? { canConfirmPublication: true as const } : {}),
      key: String(row.key), projectId: String(row.project_id),
      department: String(row.department), recordKind: kind, recordId: String(row.record_id),
      ideaId: row.idea_id === null ? null : String(row.idea_id), title: String(row.draft_title || row.title),
      leadEmployeeId: lead === null || lead === undefined ? null : String(lead), updatedAt: Number(at ?? row.created_at),
      pullRequests: kind === 'engineering' ? pulls.all(owner, row.key).map(pull => ({ number: Number(pull.number), state: String(pull.state), url: String(pull.url) })) : [] }];
  }).sort((a, b) => b.updatedAt - a.updatedAt || b.key.localeCompare(a.key));
  // Done and Cancelled: only the most recent ones; the open ones are all shown.
  const closed = cards.filter(card => card.status === 'done' || card.status === 'cancelled').slice(0, allClosed ? undefined : closedShown);
  return [...cards.filter(card => card.status !== 'done' && card.status !== 'cancelled'), ...closed];
}

export const draftEvidenceKeptMs = 7 * 86_400_000;

/** Drafts whose ticket has been Done or Cancelled for a week lose their call process files. */
export function pruneClosedDraftEvidence(cards: BoardCard[], registry: { pruneDraftProcess(projectId: string, draftId: string): number }, now: number) {
  let removed = 0;
  for (const card of cards)
    if (card.recordKind === 'draft' && (card.status === 'done' || card.status === 'cancelled') && card.updatedAt <= now - draftEvidenceKeptMs)
      removed += registry.pruneDraftProcess(card.projectId, card.recordId);
  return removed;
}

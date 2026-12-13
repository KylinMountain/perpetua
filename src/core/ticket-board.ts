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

const closedShown = 10;
const historyPageSize = 20;
type ProjectedCard = Omit<BoardCard, 'pullRequests'> & { projectTitle: string };
type TicketHistoryCursor = Pick<BoardCard, 'updatedAt' | 'key'>;
type TicketHistoryFilters = { projectId?: string; department?: string; status?: 'done' | 'cancelled'; q?: string };

const isClosed = (card: IssueStatusView) => card.status === 'done' || card.status === 'cancelled';
const newestFirst = (a: TicketHistoryCursor, b: TicketHistoryCursor) => b.updatedAt - a.updatedAt || (a.key === b.key ? 0 : a.key > b.key ? -1 : 1);

function projectCards(db: DatabaseSync, owner: string, sources: Sources, now: number, key?: string): ProjectedCard[] {
  const rows = db.prepare(`SELECT t.key,t.project_id,t.department,t.record_kind,t.record_id,t.title,t.created_at,p.title AS project_title,
      j.state AS engineering_state,j.wait_reason AS engineering_wait,j.employee_id AS engineering_lead,
      (j.state='running' AND j.actual_runtime IS NULL AND j.worker_pid IS NULL
        AND EXISTS(SELECT 1 FROM execution_attempts a
          WHERE a.owner_id=j.owner_id AND a.domain='engineering'
            AND a.operation_id='engineering:' || j.report_id || ':' || j.attempt_count
            AND a.task_id='ticket:' || t.key AND a.state IN ('launch_committed','running'))) AS engineering_start_pending,
      coalesce(j.finished_at,(SELECT max(a.started_at) FROM engineering_delivery_attempts a WHERE a.owner_id=j.owner_id AND a.report_id=j.report_id)) AS engineering_at,
      da.author_employee_id AS draft_lead,dj.updated_at AS draft_at,dj.title AS draft_title,
      (SELECT max(l.published_at) FROM article_links l WHERE l.owner_id=t.owner_id AND l.draft_id=t.record_id) AS article_at,
      x.idea_id,x.employee_id AS exploration_lead,x.created_at AS exploration_at,
      (SELECT y.id FROM idea_explorations y WHERE y.owner_id=x.owner_id AND y.idea_id=x.idea_id
        ORDER BY y.created_at DESC,y.rowid DESC LIMIT 1) AS latest_exploration_id
    FROM tickets t
    LEFT JOIN projects p ON p.owner_id=t.owner_id AND p.id=t.project_id
    LEFT JOIN engineering_delivery j ON t.record_kind='engineering' AND j.owner_id=t.owner_id AND j.report_id=t.record_id
    LEFT JOIN department_reports r ON r.owner_id=j.owner_id AND r.report_id=j.report_id
    LEFT JOIN operations_draft_assignments da ON t.record_kind='draft' AND da.owner_id=t.owner_id AND da.draft_id=t.record_id
    LEFT JOIN operations_draft_jobs dj ON t.record_kind='draft' AND dj.owner_id=t.owner_id AND dj.draft_id=t.record_id
    LEFT JOIN idea_explorations x ON t.record_kind='exploration' AND x.owner_id=t.owner_id AND x.id=t.record_id
    WHERE t.owner_id=? AND NOT EXISTS (SELECT 1 FROM ticket_trash z WHERE z.owner_id=t.owner_id AND z.ticket_key=t.key)
      AND NOT coalesce((${inactiveEngineeringOffer}),0)
      ${key === undefined ? '' : 'AND t.key=?'}`).all(owner, now, ...(key === undefined ? [] : [key])) as Array<Record<string, string | number | null>>;
  const drafts = new Map((sources.drafts ?? []).map(draft => [draft.directiveId, draft]));
  const ideas = new Map((sources.ideas ?? []).map(idea => [idea.id, idea]));
  return rows.flatMap(row => {
    const kind = row.record_kind as TicketRecordKind;
    const draft = kind === 'draft' ? drafts.get(String(row.record_id)) : undefined;
    let view: IssueStatusView | undefined, lead: unknown = null, at: unknown = null;
    if (kind === 'engineering') {
      if (row.engineering_state === null) return [];
      view = engineeringIssueStatus(String(row.engineering_state), row.engineering_wait == null ? null : String(row.engineering_wait),
        row.engineering_start_pending === 1);
      lead = row.engineering_lead; at = row.engineering_at;
    } else if (kind === 'draft') {
      // A draft that went out is Done from when it was published or confirmed, which can be long after its last job update.
      view = draft; lead = row.draft_lead;
      at = Math.max(Number(draft?.publicationConfirmedAt ?? 0), Number(row.draft_at ?? 0), Number(row.article_at ?? 0)) || null;
    } else {
      // An idea's status belongs to its newest research; earlier research on it is finished.
      const idea = row.idea_id === null ? undefined : ideas.get(String(row.idea_id));
      view = row.record_id === row.latest_exploration_id ? idea : issueView('done', '之后又研究过');
      lead = row.exploration_lead; at = row.exploration_at;
    }
    if (!view) return [];
    const { status, statusLabel, statusNote } = view;
    return [{ status, statusLabel, ...(statusNote ? { statusNote } : {}), ...(draft?.canConfirmPublication ? { canConfirmPublication: true as const } : {}),
      key: String(row.key), projectId: String(row.project_id),
      projectTitle: String(row.project_title ?? row.project_id), department: String(row.department), recordKind: kind, recordId: String(row.record_id),
      ideaId: row.idea_id === null ? null : String(row.idea_id), title: String(row.draft_title || row.title),
      leadEmployeeId: lead == null ? null : String(lead), updatedAt: Number(at ?? row.created_at) }];
  }).sort(newestFirst);
}

/** A point read of the same status as the board, without depending on a secretary turn or the board's pagination. */
export function ticketStatus(db: DatabaseSync, owner: string, key: string, now: number, lookup: {
  draft?(recordId: string): DraftView | undefined;
  idea?(ideaId: string): (IssueStatusView & { id: string }) | undefined;
}) {
  const row = db.prepare(`SELECT t.record_kind,t.record_id,x.idea_id
    FROM tickets t LEFT JOIN idea_explorations x ON t.record_kind='exploration'
      AND x.owner_id=t.owner_id AND x.id=t.record_id WHERE t.owner_id=? AND t.key=?`).get(owner, key);
  if (!row) return;
  const draft = row.record_kind === 'draft' ? lookup.draft?.(String(row.record_id)) : undefined;
  const idea = row.record_kind === 'exploration' && row.idea_id ? lookup.idea?.(String(row.idea_id)) : undefined;
  const card = projectCards(db, owner, { drafts: draft ? [draft] : [], ideas: idea ? [idea] : [] }, now, key)[0];
  if (!card) return;
  const { projectTitle: _, ...status } = card;
  return status;
}

function addPullRequests(db: DatabaseSync, owner: string, cards: ProjectedCard[]): BoardCard[] {
  const pulls = db.prepare(`SELECT p.number,p.observed_state AS state,p.url FROM ticket_pull_requests p JOIN tickets t
    ON t.owner_id=p.owner_id AND t.key=p.ticket_key WHERE p.owner_id=? AND p.ticket_key=? AND p.generation=t.generation
    AND p.excluded_at IS NULL ORDER BY p.number DESC`);
  return cards.map(({ projectTitle: _, ...card }) => ({ ...card, pullRequests: card.recordKind === 'engineering'
    ? pulls.all(owner, card.key).map(pull => ({ number: Number(pull.number), state: String(pull.state), url: String(pull.url) })) : [] }));
}

export function ticketBoard(db: DatabaseSync, owner: string, sources: Sources, now: number, allClosed = false): BoardCard[] {
  const cards = projectCards(db, owner, sources, now);
  const closed = cards.filter(isClosed).slice(0, allClosed ? undefined : closedShown);
  return addPullRequests(db, owner, [...cards.filter(card => !isClosed(card)), ...closed]);
}

export function decodeTicketHistoryCursor(value: string): TicketHistoryCursor | null {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) return null;
  try {
    const decoded = Buffer.from(value, 'base64url');
    if (decoded.toString('base64url') !== value) return null;
    const cursor: unknown = JSON.parse(decoded.toString('utf8'));
    if (!Array.isArray(cursor) || cursor.length !== 2 || !Number.isSafeInteger(cursor[0])
      || cursor[0] < 0 || typeof cursor[1] !== 'string' || !/^[A-Z]{2,5}-\d{5,}$/.test(cursor[1])) return null;
    return { updatedAt: cursor[0], key: cursor[1] };
  } catch {
    return null;
  }
}

export function ticketHistory(db: DatabaseSync, owner: string, sources: Sources, now: number,
  filters: TicketHistoryFilters, after?: TicketHistoryCursor) {
  const closed = projectCards(db, owner, sources, now).filter(isClosed);
  const projects = [...new Map(closed.map(card => [card.projectId, { id: card.projectId, title: card.projectTitle }])).values()]
    .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  const q = filters.q?.trim().toLowerCase();
  // Statuses are canonical projections of each department's records, so filter the projection before pagination.
  const window = closed.filter(card => (!filters.projectId || card.projectId === filters.projectId)
    && (!filters.department || card.department === filters.department)
    && (!filters.status || card.status === filters.status)
    && (!q || card.title.toLowerCase().includes(q) || card.key.toLowerCase().includes(q))
    && (!after || newestFirst(card, after) > 0)).slice(0, historyPageSize + 1);
  const cards = window.slice(0, historyPageSize);
  const last = cards.at(-1);
  const nextCursor = window.length > historyPageSize && last
    ? Buffer.from(JSON.stringify([last.updatedAt, last.key])).toString('base64url') : null;
  return { cards: addPullRequests(db, owner, cards), nextCursor, projects };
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

import type { DatabaseSync } from 'node:sqlite';

// Ticket keys (docs/29-tickets.md, docs/adr/003-tickets.md). A ticket is a stable key per project pointing at the
// department record that owns the work and its state; this index never holds a state of its own.

export const ticketKeyPattern = /^[A-Z]{2,5}-\d{5,}$/;

export type TicketRecordKind = 'engineering' | 'draft' | 'exploration';
export type Ticket = { key: string; projectId: string; seq: number; department: string; title: string;
  recordKind: TicketRecordKind; recordId: string; generation: number; keepOpen: boolean; createdAt: number;
  generationStartedAt: number | null };

/** Prefix candidates for a project: initials of a multi-word name, then the first letter doubled, then its first letters. */
export function prefixCandidates(name: string) {
  const words = name.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[^A-Za-z]+/).filter(Boolean).map(word => word.toUpperCase());
  const letters = words.join('');
  const candidates: string[] = [];
  if (words.length >= 2) candidates.push(words.map(word => word[0]).join('').slice(0, 5));
  if (letters) {
    candidates.push(letters[0]! + letters[0]!);
    for (let index = 1; index < letters.length; index++) candidates.push(letters[0]! + letters[index]!);
    for (let size = 3; size <= Math.min(5, letters.length); size++) candidates.push(letters.slice(0, size));
  }
  return [...new Set(candidates.filter(item => /^[A-Z]{2,5}$/.test(item)))];
}

export class TicketIndex {
  constructor(private db: DatabaseSync, private owner: string, private now: () => number = Date.now) {}

  /** The project's prefix, chosen once and never changed afterwards. Call inside the caller's transaction. */
  prefix(projectId: string) {
    const known = this.db.prepare('SELECT prefix FROM project_ticket_prefixes WHERE owner_id=? AND project_id=?').get(this.owner, projectId);
    if (known) return String(known.prefix);
    const taken = new Set(this.db.prepare('SELECT prefix FROM project_ticket_prefixes WHERE owner_id=?').all(this.owner).map(row => String(row.prefix)));
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const fallback = [...alphabet].flatMap(first => [...alphabet].map(second => first + second));
    const prefix = [...prefixCandidates(projectId), ...fallback].find(item => !taken.has(item));
    if (!prefix) throw new Error('没有可用的工单前缀');
    this.db.prepare('INSERT INTO project_ticket_prefixes(owner_id,project_id,prefix,next_seq) VALUES (?,?,?,1)').run(this.owner, projectId, prefix);
    return prefix;
  }

  /** The key the next open() in this project will get. Call inside the same transaction as that open(). */
  nextKey(projectId: string) {
    const prefix = this.prefix(projectId);
    const row = this.db.prepare('SELECT next_seq FROM project_ticket_prefixes WHERE owner_id=? AND project_id=?').get(this.owner, projectId);
    return prefix + '-' + String(Number(row!.next_seq)).padStart(5, '0');
  }

  /** Opens the ticket for a department record, or returns the one it already has. Call inside the caller's transaction. */
  open(input: { projectId: string; department: string; title: string; recordKind: TicketRecordKind; recordId: string }) {
    const existing = this.forRecord(input.recordKind, input.recordId);
    if (existing) return existing;
    const key = this.nextKey(input.projectId);
    const seq = Number(key.slice(key.indexOf('-') + 1));
    this.db.prepare('UPDATE project_ticket_prefixes SET next_seq=? WHERE owner_id=? AND project_id=?').run(seq + 1, this.owner, input.projectId);
    this.db.prepare(`INSERT INTO tickets(owner_id,key,project_id,seq,department,title,record_kind,record_id,generation,created_at)
      VALUES (?,?,?,?,?,?,?,?,1,?)`).run(this.owner, key, input.projectId, seq, input.department, input.title.slice(0, 200),
      input.recordKind, input.recordId, this.now());
    return this.get(key)!;
  }

  /** A draft ticket opened before the article had a title takes the title the article ended up with. */
  retitle(recordKind: TicketRecordKind, recordId: string, title: string) {
    const name = title.trim().slice(0, 200);
    if (!name) return false;
    return this.db.prepare('UPDATE tickets SET title=? WHERE owner_id=? AND record_kind=? AND record_id=? AND title<>?')
      .run(name, this.owner, recordKind, recordId, name).changes > 0;
  }

  get(key: string) {
    const row = this.db.prepare('SELECT * FROM tickets WHERE owner_id=? AND key=?').get(this.owner, key);
    return row ? ticket(row) : undefined;
  }

  forRecord(recordKind: TicketRecordKind, recordId: string) {
    const row = this.db.prepare('SELECT * FROM tickets WHERE owner_id=? AND record_kind=? AND record_id=?').get(this.owner, recordKind, recordId);
    return row ? ticket(row) : undefined;
  }

  /** The 老板 gave work for this ticket: it becomes the project's current ticket. */
  focus(key: string) {
    const found = this.get(key);
    if (!found) return false;
    this.db.prepare(`INSERT INTO ticket_focus(owner_id,project_id,ticket_key,updated_at) VALUES (?,?,?,?)
      ON CONFLICT(owner_id,project_id) DO UPDATE SET ticket_key=excluded.ticket_key,updated_at=excluded.updated_at`)
      .run(this.owner, found.projectId, key, this.now());
    return true;
  }

  focused(projectId: string) {
    const row = this.db.prepare('SELECT ticket_key FROM ticket_focus WHERE owner_id=? AND project_id=?').get(this.owner, projectId);
    return row ? String(row.ticket_key) : undefined;
  }

  /** Reopening starts a new delivery generation; PRs of earlier generations no longer close it. */
  nextGeneration(key: string) {
    this.db.prepare('UPDATE tickets SET generation=generation+1,generation_started_at=? WHERE owner_id=? AND key=?').run(this.now(), this.owner, key);
  }

  /** He said "先别收尾": the current generation stays open after its PRs merge. */
  keepOpen(key: string) {
    return this.db.prepare('UPDATE tickets SET keep_open_generation=generation WHERE owner_id=? AND key=?').run(this.owner, key).changes > 0;
  }

  /** 内容创作部 drafts and 实验室 explorations keep their own flows; each gets a key in the order it was started
   * (docs/29-tickets.md §8). Call inside a transaction; returns how many were keyed. */
  indexDepartmentRecords() {
    const records = this.db.prepare(`SELECT 'draft' AS kind,d.directive_id AS id,d.project_id,coalesce(j.title,d.option_id) AS title,d.started_at AS at,'operations' AS department
        FROM operations_drafts d LEFT JOIN operations_draft_jobs j ON j.owner_id=d.owner_id AND j.draft_id=d.directive_id WHERE d.owner_id=?
        AND NOT EXISTS (SELECT 1 FROM tickets t WHERE t.owner_id=d.owner_id AND t.record_kind='draft' AND t.record_id=d.directive_id)
      UNION ALL SELECT 'exploration',x.id,x.project_id,x.question,x.created_at,'lab' FROM idea_explorations x WHERE x.owner_id=?
        AND NOT EXISTS (SELECT 1 FROM tickets t WHERE t.owner_id=x.owner_id AND t.record_kind='exploration' AND t.record_id=x.id)
      ORDER BY at`).all(this.owner, this.owner) as Array<{ kind: TicketRecordKind; id: string; project_id: string; title: string; at: number; department: string }>;
    let keyed = 0;
    for (const record of records) {
      this.open({ projectId: record.project_id, department: record.department, title: record.title || record.id, recordKind: record.kind, recordId: record.id });
      keyed++;
    }
    return keyed;
  }

  /** Accepts a ticket key or a record id and returns the record id, so old ids keep working. */
  recordId(recordKind: TicketRecordKind, idOrKey: string) {
    if (!ticketKeyPattern.test(idOrKey)) return idOrKey;
    const found = this.get(idOrKey);
    return found && found.recordKind === recordKind ? found.recordId : idOrKey;
  }
}

function ticket(row: Record<string, unknown>): Ticket {
  return { key: String(row.key), projectId: String(row.project_id), seq: Number(row.seq), department: String(row.department),
    title: String(row.title), recordKind: row.record_kind as TicketRecordKind, recordId: String(row.record_id),
    generation: Number(row.generation), keepOpen: row.keep_open_generation === row.generation, createdAt: Number(row.created_at),
    generationStartedAt: row.generation_started_at == null ? null : Number(row.generation_started_at) };
}

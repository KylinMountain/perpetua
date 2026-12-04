import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { id } from './domain.js';

const input = z.strictObject({
  employeeId: id, memoryId: id.optional(), projectId: id.nullable().optional(),
  kind: z.enum(['note','experience','preference']).default('experience'),
  text: z.string().trim().min(1).max(6000), sourceRef: z.string().trim().min(1).max(500),
  sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
  confidence: z.enum(['unverified','verified']).default('unverified'),
  observedAt: z.number().int().nonnegative().optional(), validUntil: z.number().int().positive(),
  supersedesId: id.optional(),
});

export type EmployeeMemoryRecord = {
  memoryId: string; employeeId: string; projectId: string | null;
  kind: 'note' | 'experience' | 'preference'; text: string | null;
  sourceRef: string; sourceDigest: string; confidence: 'unverified' | 'verified';
  observedAt: number; validUntil: number; recordedAt: number; supersedesId: string | null;
  withdrawnAt: number | null; version: number; state: 'current' | 'withdrawn' | 'superseded' | 'expired' | 'future';
};

const superseded = `EXISTS (SELECT 1 FROM employee_memories child WHERE child.owner_id=m.owner_id
  AND child.employee_id=m.employee_id AND child.supersedes_id=m.id)`;
const columns = `m.id AS memoryId,m.employee_id AS employeeId,m.project_id AS projectId,m.kind,m.body AS text,
  m.source_ref AS sourceRef,m.source_digest AS sourceDigest,m.confidence,m.observed_at AS observedAt,
  m.valid_until AS validUntil,m.recorded_at AS recordedAt,m.supersedes_id AS supersedesId,
  m.withdrawn_at AS withdrawnAt,m.version`;

/** Personal notes are advisory evidence. These APIs never create mandates,
 * approvals, assignments or project grants. A task caller must authorize its
 * employee/project before requesting context; Owner history is a separate read. */
export class EmployeeMemory {
  constructor(private db: DatabaseSync, private owner: string, private now: () => number = Date.now) {}

  record(raw: unknown): { status: 'recorded' | 'duplicate'; memoryId: string } | { status: 'denied'; reason: string } {
    const data = input.parse(raw);
    const now = this.now();
    const observedAt = data.observedAt ?? now;
    const projectId = data.projectId ?? null;
    if (observedAt > now || data.validUntil <= observedAt || data.validUntil <= now)
      return { status: 'denied', reason: 'invalid_memory_window' };
    if (!this.db.prepare('SELECT 1 FROM employees WHERE owner_id=? AND id=?').get(this.owner,data.employeeId))
      return { status: 'denied', reason: 'employee_not_found' };
    if (projectId && !this.db.prepare('SELECT 1 FROM projects WHERE owner_id=? AND id=?').get(this.owner,projectId))
      return { status: 'denied', reason: 'project_not_found' };
    const memoryId = data.memoryId ?? randomUUID();
    const digest = createHash('sha256').update(JSON.stringify({ employeeId:data.employeeId,projectId,kind:data.kind,text:data.text,
      sourceRef:data.sourceRef,sourceDigest:data.sourceDigest,confidence:data.confidence,
      observedAt:data.observedAt ?? null,validUntil:data.validUntil,supersedesId:data.supersedesId ?? null })).digest('hex');
    const existing = this.db.prepare('SELECT record_digest FROM employee_memories WHERE owner_id=? AND employee_id=? AND id=?')
      .get(this.owner,data.employeeId,memoryId);
    if (existing) return existing.record_digest === digest ? { status:'duplicate',memoryId }
      : { status:'denied',reason:'memory_id_conflict' };
    if (data.supersedesId && !this.db.prepare(`SELECT 1 FROM employee_memories m WHERE m.owner_id=? AND m.employee_id=?
      AND m.id=? AND m.project_id IS ? AND m.withdrawn_at IS NULL AND m.observed_at<=? AND NOT ${superseded}`)
      .get(this.owner,data.employeeId,data.supersedesId,projectId,observedAt))
      return { status:'denied',reason:'memory_predecessor_unavailable' };
    this.db.prepare(`INSERT INTO employee_memories(owner_id,employee_id,id,project_id,kind,body,source_ref,source_digest,
      confidence,observed_at,valid_until,recorded_at,supersedes_id,record_digest) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(this.owner,data.employeeId,memoryId,projectId,data.kind,data.text,data.sourceRef,data.sourceDigest,
        data.confidence,observedAt,data.validUntil,now,data.supersedesId ?? null,digest);
    return { status:'recorded',memoryId };
  }

  /** Only this employee's general notes and the authorized task's project notes
   * are eligible. Omitting a project deliberately excludes all project notes. */
  recall(employeeId: string, projectId?: string, limit = 20): EmployeeMemoryRecord[] {
    id.parse(employeeId);
    if (projectId !== undefined) id.parse(projectId);
    if (!this.db.prepare("SELECT 1 FROM employees WHERE owner_id=? AND id=? AND status!='retired'").get(this.owner,employeeId)) return [];
    if (projectId !== undefined && !this.db.prepare('SELECT 1 FROM projects WHERE owner_id=? AND id=?').get(this.owner,projectId)) return [];
    const now = this.now();
    return this.db.prepare(`SELECT ${columns},'current' AS state FROM employee_memories m
      WHERE m.owner_id=? AND m.employee_id=? AND (m.project_id IS NULL OR m.project_id=?)
      AND m.withdrawn_at IS NULL AND m.observed_at<=? AND m.valid_until>? AND NOT ${superseded}
      ORDER BY m.sequence DESC LIMIT ?`).all(this.owner,employeeId,projectId ?? null,now,now,
        Math.max(1,Math.min(100,Number.isFinite(limit) ? Math.floor(limit) : 20))) as EmployeeMemoryRecord[];
  }

  withdraw(raw: unknown): boolean {
    const data = z.strictObject({ employeeId:id,memoryId:id,expectedVersion:z.number().int().positive().optional() }).parse(raw);
    const row = this.db.prepare('SELECT version,withdrawn_at FROM employee_memories WHERE owner_id=? AND employee_id=? AND id=?')
      .get(this.owner,data.employeeId,data.memoryId);
    if (!row) return false;
    if (data.expectedVersion !== undefined && Number(row.version) !== data.expectedVersion) return false;
    if (row.withdrawn_at !== null) return true;
    return this.db.prepare(`UPDATE employee_memories SET body=NULL,withdrawn_at=?,version=version+1
      WHERE owner_id=? AND employee_id=? AND id=? AND version=? AND withdrawn_at IS NULL`)
      .run(this.now(),this.owner,data.employeeId,data.memoryId,Number(row.version)).changes > 0;
  }

  /** Owner-facing audit history. Retraction erases the body; identifiers and
   * provenance remain so earlier notes can never silently become current again. */
  history(employeeId: string, limit = 100): EmployeeMemoryRecord[] {
    id.parse(employeeId);
    const now = this.now();
    return this.db.prepare(`SELECT ${columns},CASE WHEN m.withdrawn_at IS NOT NULL THEN 'withdrawn'
      WHEN ${superseded} THEN 'superseded' WHEN m.observed_at>? THEN 'future' WHEN m.valid_until<=? THEN 'expired'
      ELSE 'current' END AS state FROM employee_memories m WHERE m.owner_id=? AND m.employee_id=?
      ORDER BY m.sequence DESC LIMIT ?`).all(now,now,this.owner,employeeId,
        Math.max(1,Math.min(500,Number.isFinite(limit) ? Math.floor(limit) : 100))) as EmployeeMemoryRecord[];
  }
}

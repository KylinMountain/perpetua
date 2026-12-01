import type { DatabaseSync } from 'node:sqlite';
import type { OwnerCommand, ProjectMemory, ProjectScope } from './domain.js';

type MemoryInput = Extract<OwnerCommand, { type: 'RecordProjectMemory' }>['payload'];

const superseded = `EXISTS (SELECT 1 FROM project_memories child WHERE child.owner_id=m.owner_id
  AND child.project_id=m.project_id AND child.supersedes_id=m.id)`;
const experienceJoin = `LEFT JOIN project_experiences x
  ON x.owner_id=m.owner_id AND x.project_id=m.project_id AND x.memory_id=m.id`;
const experienceSource = `${experienceJoin} LEFT JOIN outcomes source
  ON source.owner_id=x.owner_id AND source.project_id=x.project_id AND source.id=x.source_outcome_id`;
const usableExperience = `(x.memory_id IS NULL OR (x.verdict IS 'validated' AND EXISTS (
  SELECT 1 FROM goals g WHERE g.owner_id=source.owner_id AND g.project_id=source.project_id AND g.id=source.goal_id
    AND g.version=source.goal_version)))`;
const memoryKind = "CASE WHEN x.memory_id IS NULL THEN m.kind ELSE 'experience' END AS kind";

export function recordProjectMemory(db: DatabaseSync, scope: ProjectScope, input: MemoryInput, now: number) {
  const { ownerId, projectId } = scope;
  const { memoryId, observedAt, validUntil, supersedesId } = input;
  if (observedAt > now || validUntil <= observedAt) return 'invalid_memory_window';
  if (supersedesId !== undefined && !db.prepare(`SELECT 1 FROM project_memories m
    WHERE owner_id=? AND project_id=? AND id=? AND observed_at<=? AND withdrawn_at IS NULL AND NOT ${superseded}`)
    .get(ownerId, projectId, supersedesId, observedAt)) return 'memory_predecessor_unavailable';

  const inserted = db.prepare(`INSERT INTO project_memories
    (owner_id,project_id,id,kind,body,observed_at,valid_until,evidence_digest,supersedes_id,recorded_at)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(owner_id,project_id,id) DO NOTHING`)
    .run(ownerId, projectId, memoryId, input.kind, input.text, observedAt, validUntil, input.evidenceDigest, supersedesId ?? null, now);
  if (!inserted.changes) return 'memory_id_in_use';
}

export function withdrawProjectMemory(db: DatabaseSync, scope: ProjectScope, memoryId: string, now: number) {
  return db.prepare(`UPDATE project_memories SET body=NULL,withdrawn_at=?
    WHERE owner_id=? AND project_id=? AND id=? AND withdrawn_at IS NULL`)
    .run(now, scope.ownerId, scope.projectId, memoryId).changes > 0;
}

export function projectMemoryHistory(db: DatabaseSync, ownerId: string, now: number, after: number, limit: number) {
  return db.prepare(`SELECT m.sequence,m.project_id AS projectId,m.id AS memoryId,${memoryKind},'owner_attestation' AS source,
    m.body AS text,m.observed_at AS observedAt,
    m.valid_until AS validUntil,m.evidence_digest AS evidenceDigest,m.supersedes_id AS supersedesId,
    x.source_outcome_id AS sourceOutcomeId,x.review_evaluation_id AS reviewEvaluationId,x.countercheck_digest AS countercheckDigest,
    CASE WHEN x.memory_id IS NULL THEN NULL ELSE coalesce(x.verdict,'experimental') END AS experienceState,
    CASE WHEN m.withdrawn_at IS NOT NULL THEN 'withdrawn' WHEN ${superseded} THEN 'superseded'
      WHEN m.valid_until<=? THEN 'expired' ELSE 'current' END AS state
    FROM project_memories m ${experienceJoin} WHERE m.owner_id=? AND m.sequence>? ORDER BY m.sequence LIMIT ?`).all(now, ownerId, after, limit);
}

export function planningMemories(db: DatabaseSync, scope: ProjectScope, now: number): ProjectMemory[] {
  return db.prepare(`SELECT m.id AS memoryId,${memoryKind},m.body AS text,m.observed_at AS observedAt,m.valid_until AS validUntil,
    m.evidence_digest AS evidenceDigest,source.goal_id AS goalId,source.goal_version AS goalVersion
    FROM project_memories m ${experienceSource}
    WHERE m.owner_id=? AND m.project_id=? AND m.observed_at<=? AND m.valid_until>?
      AND m.withdrawn_at IS NULL AND NOT ${superseded} AND ${usableExperience} ORDER BY m.sequence DESC LIMIT 20`)
    .all(scope.ownerId, scope.projectId, now, now) as unknown as ProjectMemory[];
}

export function planMemoryRefsCurrent(db: DatabaseSync, scope: ProjectScope, planId: string, now: number): boolean {
  return !db.prepare(`SELECT 1 FROM plan_memory_refs ref
    JOIN project_memories m ON m.owner_id=ref.owner_id AND m.project_id=ref.project_id AND m.id=ref.memory_id
    ${experienceSource}
    WHERE ref.owner_id=? AND ref.project_id=? AND ref.plan_id=?
      AND (m.observed_at>? OR m.valid_until<=? OR m.withdrawn_at IS NOT NULL OR ${superseded} OR NOT ${usableExperience}) LIMIT 1`)
    .get(scope.ownerId, scope.projectId, planId, now, now);
}

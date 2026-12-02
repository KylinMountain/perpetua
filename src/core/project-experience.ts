import type { DatabaseSync } from 'node:sqlite';
import type { OwnerCommand, ProjectScope } from './domain.js';
import { recordProjectMemory } from './project-memory.js';

type Candidate = Extract<OwnerCommand, { type: 'RecordExperienceCandidate' }>['payload'];
type Review = Extract<OwnerCommand, { type: 'ReviewExperienceCandidate' }>['payload'];

export function recordExperienceCandidate(db: DatabaseSync, scope: ProjectScope, input: Candidate, now: number) {
  if (input.validUntil <= now) return 'experience_window_expired';
  const source = db.prepare(`SELECT o.recorded_at,e.evidence_hash FROM outcomes o JOIN evaluations e ON e.id=o.evaluation_id
    WHERE o.owner_id=? AND o.project_id=? AND o.id=? AND e.verdict='accepted' AND e.evidence_hash IS NOT NULL`)
    .get(scope.ownerId, scope.projectId, input.sourceOutcomeId);
  if (!source) return 'experience_source_outcome_unavailable';
  const error = recordProjectMemory(db, scope, {
    memoryId: input.memoryId, kind: 'hypothesis', text: input.text, observedAt: Number(source.recorded_at),
    validUntil: input.validUntil, evidenceDigest: String(source.evidence_hash),
  }, now);
  if (error) return error;
  db.prepare('INSERT INTO project_experiences (owner_id,project_id,memory_id,source_outcome_id) VALUES (?,?,?,?)')
    .run(scope.ownerId, scope.projectId, input.memoryId, input.sourceOutcomeId);
}

export function reviewExperienceCandidate(db: DatabaseSync, scope: ProjectScope, input: Review, now: number) {
  const candidate = db.prepare(`SELECT source.goal_id,source.goal_version,source.evaluation_id,m.recorded_at
    FROM project_experiences x
    JOIN project_memories m ON m.owner_id=x.owner_id AND m.project_id=x.project_id AND m.id=x.memory_id
    JOIN outcomes source ON source.owner_id=x.owner_id AND source.project_id=x.project_id AND source.id=x.source_outcome_id
    WHERE x.owner_id=? AND x.project_id=? AND x.memory_id=? AND x.verdict IS NULL
      AND m.withdrawn_at IS NULL AND m.valid_until>?
      AND NOT EXISTS (SELECT 1 FROM project_memories child WHERE child.owner_id=m.owner_id
        AND child.project_id=m.project_id AND child.supersedes_id=m.id)`)
    .get(scope.ownerId, scope.projectId, input.memoryId, now);
  if (!candidate) return 'experience_candidate_unavailable';
  const expected = input.verdict === 'validated' ? 'accepted' : 'failed';
  const evidence = db.prepare(`SELECT 1 FROM evaluations e JOIN tasks t ON t.id=e.task_id
    WHERE e.owner_id=? AND e.project_id=? AND e.id=? AND e.id<>? AND e.verdict=?
      AND e.evidence_hash IS NOT NULL AND e.recorded_at>? AND e.recorded_at<=?
      AND t.goal_id=? AND t.goal_version=?`)
    .get(scope.ownerId, scope.projectId, input.evaluationId, candidate.evaluation_id, expected,
      candidate.recorded_at, now, candidate.goal_id, candidate.goal_version);
  if (!evidence) return 'experience_review_evidence_mismatch';
  db.prepare(`UPDATE project_experiences SET review_evaluation_id=?,verdict=?,countercheck_digest=?,reviewed_at=?
    WHERE owner_id=? AND project_id=? AND memory_id=?`).run(input.evaluationId, input.verdict, input.countercheckDigest,
    now, scope.ownerId, scope.projectId, input.memoryId);
}

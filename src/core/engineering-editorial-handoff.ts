import type { DatabaseSync } from 'node:sqlite';

export const engineeringEditorialHandoffWaitMigration = `
  CREATE TABLE engineering_editorial_handoff_waits (
    owner_id TEXT NOT NULL, report_id TEXT NOT NULL, source_attempt INTEGER NOT NULL, source_digest TEXT,
    reason TEXT NOT NULL, retry_at INTEGER NOT NULL, PRIMARY KEY(owner_id,report_id),
    FOREIGN KEY(owner_id,report_id) REFERENCES engineering_delivery(owner_id,report_id) ON DELETE CASCADE
  ) STRICT;
`;

type HandoffCandidate = { reportId: string; projectId: string; employeeId: string | null;
  reviewerEmployeeId: string | null; sourceAttempt: number; sourceDigest: string | null };

// Cross-domain read models and fencing for the existing shared SQLite transaction.
// Neither business package needs to import or own the other package's tables.

export function acceptedEngineeringSource(db: DatabaseSync, ownerId: string, reportId: string) {
  return db.prepare(`SELECT j.*,e.name FROM engineering_delivery j JOIN employees e ON e.owner_id=j.owner_id AND e.id=j.employee_id
        WHERE j.owner_id=? AND j.report_id=? AND j.state='done' AND j.cancel_requested_at IS NULL`).get(ownerId, reportId);
}

export function currentEngineeringMaterial(db: DatabaseSync, ownerId: string, draftId: string) {
  return db.prepare(`SELECT h.material_state,h.source_attempt,h.source_digest,j.attempt,j.artifact_digest,j.cancel_requested_at
      FROM engineering_editorial_handoffs h JOIN engineering_delivery j ON j.owner_id=h.owner_id AND j.report_id=h.report_id
      WHERE h.owner_id=? AND h.draft_id=?`).get(ownerId, draftId);
}

export function boundEngineeringWorkspace(db: DatabaseSync, ownerId: string, draftId: string) {
  return db.prepare(`SELECT h.source_digest,j.project_id AS source_project_id,j.worktree,j.goal,j.artifact_exclusions,p.workspace FROM engineering_editorial_handoffs h
      JOIN engineering_delivery j ON j.owner_id=h.owner_id AND j.report_id=h.report_id
      JOIN projects p ON p.owner_id=j.owner_id AND p.id=j.project_id WHERE h.owner_id=? AND h.draft_id=?`).get(ownerId, draftId);
}

export function markReplacedEngineeringSources(db: DatabaseSync, ownerId: string) {
  return db.prepare(`UPDATE engineering_editorial_handoffs AS h SET material_state='stale' WHERE h.owner_id=? AND EXISTS
        (SELECT 1 FROM engineering_delivery j WHERE j.owner_id=h.owner_id AND j.report_id=h.report_id
          AND (j.attempt!=h.source_attempt OR j.artifact_digest IS NOT h.source_digest))`).run(ownerId);
}

const currentWaitJoin = `w.owner_id=j.owner_id AND w.report_id=j.report_id
  AND w.source_attempt=j.attempt AND w.source_digest IS j.artifact_digest`;

export function dueEngineeringEditorialHandoffs(db: DatabaseSync, ownerId: string, now: number) {
  return db.prepare(`SELECT j.report_id AS reportId,json_extract(j.goal,'$.editorial.projectId') AS projectId,
        json_extract(j.goal,'$.editorial.employeeId') AS employeeId,json_extract(j.goal,'$.editorial.reviewerEmployeeId') AS reviewerEmployeeId,
        j.attempt AS sourceAttempt,j.artifact_digest AS sourceDigest
        FROM engineering_delivery j LEFT JOIN engineering_editorial_handoff_waits w ON ${currentWaitJoin}
        WHERE j.owner_id=? AND j.state='done' AND j.cancel_requested_at IS NULL
        AND (w.retry_at IS NULL OR w.retry_at<=?)
        AND json_extract(j.goal,'$.editorial.projectId') IS NOT NULL AND NOT EXISTS
        (SELECT 1 FROM engineering_editorial_handoffs h WHERE h.owner_id=j.owner_id AND h.report_id=j.report_id)
        ORDER BY coalesce(w.retry_at,j.finished_at,0),j.rowid LIMIT 4`).all(ownerId, now) as unknown as HandoffCandidate[];
}

export function deferEngineeringEditorialHandoff(db: DatabaseSync, ownerId: string,
  candidate: HandoffCandidate, reason: string, retryAt: number) {
  db.prepare(`INSERT INTO engineering_editorial_handoff_waits VALUES (?,?,?,?,?,?)
    ON CONFLICT(owner_id,report_id) DO UPDATE SET source_attempt=excluded.source_attempt,
      source_digest=excluded.source_digest,reason=excluded.reason,retry_at=excluded.retry_at`)
    .run(ownerId, candidate.reportId, candidate.sourceAttempt, candidate.sourceDigest, reason, retryAt);
}

export function clearEngineeringEditorialHandoffWait(db: DatabaseSync, ownerId: string, reportId: string) {
  db.prepare('DELETE FROM engineering_editorial_handoff_waits WHERE owner_id=? AND report_id=?').run(ownerId, reportId);
}

export function waitingEngineeringEditorialHandoffs(db: DatabaseSync, ownerId: string) {
  return db.prepare(`SELECT j.report_id AS reportId,j.ticket_key AS ticketKey,
    json_extract(j.goal,'$.editorial.projectId') AS projectId,w.reason,w.retry_at AS retryAt
    FROM engineering_editorial_handoff_waits w JOIN engineering_delivery j ON ${currentWaitJoin}
    WHERE w.owner_id=? AND j.state='done' AND j.cancel_requested_at IS NULL
    ORDER BY w.retry_at,j.rowid LIMIT 50`).all(ownerId);
}

export function invalidateEngineeringHandoff(db: DatabaseSync, ownerId: string, reportId: string, attempt: number, digest: string) {
  return db.prepare("UPDATE engineering_editorial_handoffs SET material_state='stale' WHERE owner_id=? AND report_id=? AND (source_attempt!=? OR source_digest IS NOT ?)").run(ownerId, reportId, attempt, digest);
}

export function existingEngineeringHandoff(db: DatabaseSync, ownerId: string, reportId: string) {
  return db.prepare(
      'SELECT 1 FROM engineering_editorial_handoffs WHERE owner_id=? AND report_id=?').get(ownerId, reportId);
}

export function engineeringEditorialDependencies(db: DatabaseSync, ownerId: string, reportId: string) {
  return db.prepare(`SELECT h.draft_id AS draftId,h.project_id AS projectId,h.employee_id AS leadEmployeeId,
        h.material_state AS materialState,j.state,j.stage,j.reason,a.reviewer_employee_id AS reviewerEmployeeId,
        a.cancellation_state AS cancellationState,a.exit_confirmed AS exitConfirmed FROM engineering_editorial_handoffs h
        JOIN operations_draft_jobs j ON j.owner_id=h.owner_id AND j.draft_id=h.draft_id
        LEFT JOIN operations_draft_assignments a ON a.owner_id=h.owner_id AND a.draft_id=h.draft_id
        WHERE h.owner_id=? AND h.report_id=?`).all(ownerId, reportId);
}

export function engineeringEditorialProgress(db: DatabaseSync, ownerId: string, reportId: string) {
  return db.prepare(`SELECT h.draft_id,j.state,a.cancellation_state,a.exit_confirmed FROM engineering_editorial_handoffs h
          JOIN operations_draft_jobs j ON j.owner_id=h.owner_id AND j.draft_id=h.draft_id LEFT JOIN operations_draft_assignments a
          ON a.owner_id=h.owner_id AND a.draft_id=h.draft_id WHERE h.owner_id=? AND h.report_id=?`).get(ownerId, reportId);
}

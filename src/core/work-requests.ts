import { createHash, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { OwnerCommand, ProjectScope } from './domain.js';

type Proposal = Extract<OwnerCommand, { type: 'ProposeWorkRequest' }>['payload'];
export type WorkRequestRow = ProjectScope & { id: string; goal_id: string; goal_version: number; charter_revision: number;
  responsibility_generation: number; expected: string; max_units: number; deadline: number; task_id: string | null;
  cancelled_at: number | null; response: 'accepted' | 'rejected' | null };

export function proposeWorkRequest(db: DatabaseSync, scope: ProjectScope, data: Proposal, authority: {
  goalVersion: number; charterRevision: number; generation: number;
}, now: number): string | undefined {
  if (data.fromRole === data.toRole || data.deadline <= now) return 'invalid_work_request';
  if (new Set(data.dependencies).size !== data.dependencies.length) return 'work_request_duplicate_dependency';
  const prior = db.prepare('SELECT depth FROM work_requests WHERE owner_id=? AND project_id=? AND id=?');
  let depth = 1;
  for (const dependency of data.dependencies) {
    const row = prior.get(scope.ownerId, scope.projectId, dependency);
    if (!row) return 'work_request_dependency_unavailable';
    depth = Math.max(depth, Number(row.depth) + 1);
  }
  if (depth > 3) return 'work_request_depth_exceeded';
  const inserted = db.prepare(`INSERT INTO work_requests(owner_id,project_id,id,goal_id,goal_version,charter_revision,responsibility_generation,
    from_role,to_role,deliverable,expected,evidence_digest,acceptance_digest,deadline,max_units,depth,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`).run(scope.ownerId, scope.projectId, data.requestId, data.goalId,
    authority.goalVersion, authority.charterRevision, authority.generation, data.fromRole, data.toRole, data.deliverable, data.expected,
    data.evidenceDigest, data.acceptanceDigest, data.deadline, data.maxUnits, depth, now);
  if (!inserted.changes) return 'work_request_identity_in_use';
  const link = db.prepare('INSERT INTO work_request_dependencies VALUES (?,?,?,?)');
  for (const dependency of data.dependencies) link.run(scope.ownerId, scope.projectId, data.requestId, dependency);
}

export function respondToWorkRequest(db: DatabaseSync, ownerId: string, requestId: string, token: string,
  response: 'accepted' | 'rejected', now: number): ProjectScope | undefined {
  if (!/^[a-f0-9]{64}$/.test(token)) return;
  const row = db.prepare(`SELECT w.project_id,w.acceptance_digest FROM work_requests w
    JOIN projects p ON p.owner_id=w.owner_id AND p.id=w.project_id
    JOIN goals g ON g.owner_id=w.owner_id AND g.project_id=w.project_id AND g.id=w.goal_id AND g.version=w.goal_version
    JOIN responsibilities r ON r.owner_id=w.owner_id AND r.project_id=w.project_id AND r.charter_revision=w.charter_revision
      AND r.generation=w.responsibility_generation
    WHERE w.owner_id=? AND w.id=? AND w.response IS NULL AND w.cancelled_at IS NULL AND w.deadline>? AND p.state='active'
      AND NOT EXISTS (SELECT 1 FROM responsibility_transfers tr WHERE tr.owner_id=w.owner_id AND tr.project_id=w.project_id AND tr.state='pending')`)
    .get(ownerId, requestId, now);
  if (!row || !timingSafeEqual(Buffer.from(String(row.acceptance_digest), 'hex'), createHash('sha256').update(token).digest())) return;
  db.prepare('UPDATE work_requests SET response=?,responded_at=? WHERE owner_id=? AND id=?').run(response, now, ownerId, requestId);
  return { ownerId, projectId: String(row.project_id) };
}

export function eligibleWorkRequests(db: DatabaseSync, now: number): WorkRequestRow[] {
  return db.prepare(`SELECT w.*,w.owner_id AS ownerId,w.project_id AS projectId FROM work_requests w
    JOIN projects p ON p.owner_id=w.owner_id AND p.id=w.project_id AND p.state='active'
    WHERE w.response='accepted' AND w.cancelled_at IS NULL AND w.task_id IS NULL AND w.deadline>?
    AND NOT EXISTS (SELECT 1 FROM responsibility_transfers tr WHERE tr.owner_id=w.owner_id AND tr.project_id=w.project_id AND tr.state='pending')
    AND NOT EXISTS (SELECT 1 FROM work_request_dependencies d JOIN work_requests prior ON prior.owner_id=d.owner_id
      AND prior.project_id=d.project_id AND prior.id=d.dependency_id
      WHERE d.owner_id=w.owner_id AND d.project_id=w.project_id AND d.request_id=w.id AND prior.evaluation_id IS NULL)
    ORDER BY p.priority DESC,w.deadline,w.sequence`).all(now) as unknown as WorkRequestRow[];
}

export function projectWorkRequests(db: DatabaseSync, scope: ProjectScope, now: number) {
  const dependencies = db.prepare(`SELECT d.dependency_id AS id,prior.evaluation_id IS NOT NULL AS completed FROM work_request_dependencies d
    JOIN work_requests prior ON prior.owner_id=d.owner_id AND prior.project_id=d.project_id AND prior.id=d.dependency_id
    WHERE d.owner_id=? AND d.project_id=? AND d.request_id=? ORDER BY d.dependency_id`);
  const rows = db.prepare(`SELECT w.id,w.goal_id AS goalId,w.from_role AS fromRole,w.to_role AS toRole,w.deliverable,w.expected,
      w.deadline,w.max_units AS maxUnits,w.depth,w.response,w.responded_at AS respondedAt,w.cancelled_at AS cancelledAt,
      w.cancel_reason AS cancelReason,w.evaluation_id AS evaluationId,w.task_id AS taskId,t.state AS taskState,
      w.evidence_digest AS evidenceDigest,(g.version<>w.goal_version OR r.generation<>w.responsibility_generation
        OR r.charter_revision<>w.charter_revision) AS stale
    FROM work_requests w JOIN goals g ON g.owner_id=w.owner_id AND g.project_id=w.project_id AND g.id=w.goal_id
    JOIN responsibilities r ON r.owner_id=w.owner_id AND r.project_id=w.project_id
    LEFT JOIN tasks t ON t.id=w.task_id WHERE w.owner_id=? AND w.project_id=? ORDER BY w.sequence`)
    .all(scope.ownerId, scope.projectId);
  return rows.map(({ stale, ...row }) => {
    const requires = dependencies.all(scope.ownerId, scope.projectId, row.id).map(item => ({ id: item.id, completed: item.completed === 1 }));
    let state = 'accepted';
    if (row.evaluationId !== null) state = 'completed';
    else if (row.cancelledAt !== null) state = 'cancelled';
    else if (row.response === 'rejected') state = 'rejected';
    else if (Number(row.deadline) <= now) state = 'expired';
    else if (stale || ['failed','unknown','cancelled'].includes(String(row.taskState))) state = 'blocked';
    else if (row.response === null) state = 'proposed';
    else if (requires.some(item => !item.completed)) state = 'blocked';
    return { ...row, state, dependencies: requires };
  });
}

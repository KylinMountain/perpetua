import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { timeAfter } from './domain.js';
import type { Goal, ProjectScope } from './domain.js';

type GoalRef = Pick<Goal, 'id' | 'version'>;
type Cadence = { periodMs: number; deliverable: string };
type Window = { commitmentId: string; goalId: string; start: number; end: number; skipped: number };

export function supportsRecurrence(kind: Goal['kind']) {
  return kind === 'recurring' || kind === 'maintenance';
}

function bindWindow(db: DatabaseSync, scope: ProjectScope, goal: GoalRef, commitmentId: string, start: number, end: number) {
  db.prepare(`INSERT INTO commitment_windows (owner_id,project_id,goal_id,goal_version,window_start,window_end,commitment_id)
    VALUES (?,?,?,?,?,?,?)`).run(scope.ownerId, scope.projectId, goal.id, goal.version, start, end, commitmentId);
}

function createCommitment(db: DatabaseSync, scope: ProjectScope, goal: GoalRef, deliverable: string, end: number, now: number) {
  const id = randomUUID();
  db.prepare(`INSERT INTO commitments (owner_id,project_id,id,goal_id,goal_version,deliverable,due_at,created_at)
    VALUES (?,?,?,?,?,?,?,?)`).run(scope.ownerId, scope.projectId, id, goal.id, goal.version, deliverable, end, now);
  return id;
}

export function initializeCadence(db: DatabaseSync, scope: ProjectScope, goal: GoalRef, cadence: Cadence, now: number,
  first?: { commitmentId: string; dueAt: number }) {
  db.prepare('INSERT INTO goal_cadences VALUES (?,?,?,?,?,?)')
    .run(scope.ownerId, scope.projectId, goal.id, goal.version, cadence.periodMs, cadence.deliverable);
  const end = first?.dueAt ?? timeAfter(now, cadence.periodMs);
  const commitmentId = first?.commitmentId ?? createCommitment(db, scope, goal, cadence.deliverable, end, now);
  bindWindow(db, scope, goal, commitmentId, now, end);
}

export function priorCadence(db: DatabaseSync, scope: ProjectScope, goal: GoalRef): Cadence | undefined {
  return db.prepare(`SELECT period_ms AS periodMs,deliverable FROM goal_cadences
    WHERE owner_id=? AND project_id=? AND goal_id=? AND goal_version=?`)
    .get(scope.ownerId, scope.projectId, goal.id, goal.version) as Cadence | undefined;
}

export function advanceCadences(db: DatabaseSync, scope: ProjectScope, now: number) {
  const active = db.prepare(`SELECT c.goal_id AS goalId,c.goal_version AS version,c.period_ms AS periodMs,c.deliverable,
      (SELECT max(w.window_end) FROM commitment_windows w WHERE w.owner_id=c.owner_id AND w.project_id=c.project_id
        AND w.goal_id=c.goal_id AND w.goal_version=c.goal_version) AS lastEnd
    FROM goal_cadences c JOIN goals g ON g.owner_id=c.owner_id AND g.project_id=c.project_id AND g.id=c.goal_id
      AND g.version=c.goal_version WHERE c.owner_id=? AND c.project_id=? ORDER BY c.goal_id`)
    .all(scope.ownerId, scope.projectId) as unknown as (Cadence & { goalId: string; version: number; lastEnd: number })[];
  const created: Window[] = [];
  let next: number | null = null;
  for (const cadence of active) {
    if (cadence.lastEnd > now) {
      next = Math.min(next ?? cadence.lastEnd, cadence.lastEnd);
      continue;
    }
    const skipped = Math.floor((now - cadence.lastEnd) / cadence.periodMs);
    const start = cadence.lastEnd + skipped * cadence.periodMs;
    const end = timeAfter(start, cadence.periodMs);
    if (end <= now) continue;
    const goal = { id: cadence.goalId, version: cadence.version };
    const commitmentId = createCommitment(db, scope, goal, cadence.deliverable, end, now);
    bindWindow(db, scope, goal, commitmentId, start, end);
    created.push({ commitmentId, goalId: goal.id, start, end, skipped });
    next = Math.min(next ?? end, end);
  }
  return { created, next };
}

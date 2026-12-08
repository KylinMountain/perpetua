import type { DatabaseSync } from 'node:sqlite';

/** Same-project parallel work. When on, a new engineering ticket in a Git project gets its own worktree, so tickets of
 * one project may run side by side; off keeps one ticket at a time per project checkout. */
export function parallelWorktrees(db: DatabaseSync, ownerId: string) {
  const row = db.prepare('SELECT parallel_worktrees FROM engineering_settings WHERE owner_id=?').get(ownerId);
  return Boolean(row?.parallel_worktrees);
}

export function setParallelWorktrees(db: DatabaseSync, ownerId: string, enabled: boolean, now = Date.now()) {
  db.prepare(`INSERT INTO engineering_settings VALUES (?,?,?)
    ON CONFLICT(owner_id) DO UPDATE SET parallel_worktrees=excluded.parallel_worktrees,updated_at=excluded.updated_at`)
    .run(ownerId, enabled ? 1 : 0, now);
}

import type { DatabaseSync } from 'node:sqlite';

/** The most engineering tickets the Owner may let run at once; the daemon keeps this many workers ready. */
export const maxRunningLimit = 8;
const defaultMaxRunning = 2;

/** Engineering scheduling the Owner sets. parallelWorktrees: a new ticket in a Git project gets its own worktree, so
 * tickets of one project may run side by side. maxRunning: how many tickets run at once across all projects. */
export function engineeringSettings(db: DatabaseSync, ownerId: string) {
  const row = db.prepare('SELECT parallel_worktrees,max_running FROM engineering_settings WHERE owner_id=?').get(ownerId);
  return { parallelWorktrees: Boolean(row?.parallel_worktrees), maxRunning: row ? Number(row.max_running) : defaultMaxRunning, maxRunningLimit };
}

export function setEngineeringSettings(db: DatabaseSync, ownerId: string,
  patch: { parallelWorktrees?: boolean; maxRunning?: number }, now = Date.now()) {
  if (patch.maxRunning !== undefined && (!Number.isInteger(patch.maxRunning) || patch.maxRunning < 1 || patch.maxRunning > maxRunningLimit))
    throw new Error('max_running_out_of_range');
  const current = engineeringSettings(db, ownerId);
  db.prepare(`INSERT INTO engineering_settings (owner_id,parallel_worktrees,max_running,updated_at) VALUES (?,?,?,?)
    ON CONFLICT(owner_id) DO UPDATE SET parallel_worktrees=excluded.parallel_worktrees,max_running=excluded.max_running,
    updated_at=excluded.updated_at`)
    .run(ownerId, (patch.parallelWorktrees ?? current.parallelWorktrees) ? 1 : 0, patch.maxRunning ?? current.maxRunning, now);
}

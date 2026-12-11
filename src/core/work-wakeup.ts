import { addAbortListener } from 'node:events';
import type { DatabaseSync } from 'node:sqlite';

/** Wakeups are coalesced hints. The generation closes the race between a
 * worker's empty scan and going to sleep; it is not a queue or a claim. */
export class WorkWake {
  private generation = 0;
  private readonly sleeping = new Set<() => void>();

  snapshot(): number { return this.generation; }

  readonly wake = () => {
    this.generation++;
    for (const resume of this.sleeping) resume();
  };

  wait(seen: number, signal: AbortSignal, fallbackMs: number | null, unrefTimer = false): Promise<void> {
    if (this.generation !== seen || signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
      let fallback: ReturnType<typeof setTimeout> | undefined;
      const resume = () => {
        this.sleeping.delete(resume);
        if (fallback) clearTimeout(fallback);
        abort[Symbol.dispose]();
        resolve();
      };
      const abort = addAbortListener(signal, resume);
      this.sleeping.add(resume);
      if (fallbackMs !== null) {
        fallback = setTimeout(resume, fallbackMs);
        if (unrefTimer) fallback.unref();
      }
    });
  }
}

const watchedConnections = new WeakSet<DatabaseSync>();

/** Used only to avoid missing a slot release between an admission failure and
 * persisting its retry time. It cannot confer capacity or authorize work. */
export function localSlotReleaseGeneration(db: DatabaseSync, owner: string): number | undefined {
  if (!watchedConnections.has(db)) return;
  return Number(db.prepare('SELECT generation FROM temp.work_slot_releases WHERE owner_id=?').get(owner)?.generation ?? 0);
}

const transitions: ReadonlyArray<readonly [table: string, event: string, condition: string]> = [
  ['dispatches', 'INSERT', "NEW.state='queued'"],
  ['dispatches', 'UPDATE OF state', "OLD.state<>NEW.state AND NEW.state IN ('queued','succeeded','failed','cancelled')"],
  ['engineering_delivery', 'INSERT', "NEW.state='queued'"],
  ['engineering_delivery', 'UPDATE OF state,exit_confirmed,pending_notes',
    "(OLD.state<>NEW.state AND NEW.state IN ('queued','in_review','done','blocked','cancelled','awaiting_worker','interrupted','unknown_start','draining'))"
      + " OR (NEW.exit_confirmed=1 AND OLD.exit_confirmed=0)"
      + " OR (NEW.pending_notes IS NOT NULL AND NEW.pending_notes IS NOT OLD.pending_notes)"],
  ['engineering_settings', 'INSERT', '1'],
  ['engineering_settings', 'UPDATE OF max_running,parallel_worktrees',
    'NEW.max_running>OLD.max_running OR OLD.parallel_worktrees<>NEW.parallel_worktrees'],
  ['operations_draft_jobs', 'INSERT', "NEW.state='pending'"],
  ['operations_draft_jobs', 'UPDATE OF state,stage,revision,retry_at',
    "NEW.state='pending' AND (OLD.state<>NEW.state OR OLD.stage<>NEW.stage OR OLD.revision<>NEW.revision OR (OLD.retry_at IS NOT NULL AND NEW.retry_at IS NULL))"],
  ['topic_round_requests', 'INSERT', "NEW.state='pending'"],
  ['project_directives', 'INSERT', "NEW.kind='choose'"],
  ['operations_publications', 'INSERT', "NEW.state='waiting'"],
  ['operations_publications', 'UPDATE OF state,report_id',
    "NEW.state='waiting' AND (OLD.state<>NEW.state OR OLD.report_id<>NEW.report_id)"],
  ['execution_attempts', 'UPDATE OF state',
    "OLD.state<>NEW.state AND NEW.state IN ('running','unknown','not_started','stopped','completed')"],
  ['workspace_session_uses', 'UPDATE OF state', "OLD.state<>NEW.state AND NEW.state='finished'"],
  ['reservations', 'UPDATE OF state', "OLD.state<>NEW.state AND NEW.state IN ('settled','released')"],
  ['wakeups', 'INSERT', '1'],
  ['wakeups', 'UPDATE OF generation,due_at', 'NEW.generation<>OLD.generation OR NEW.due_at<OLD.due_at'],
];

/**
 * Install only on the local daemon's migrated connection. These TEMP triggers
 * mark a one-bit TEMP row inside the actual business transaction (including bare
 * statements and nested writes). A microtask can only consume that marker
 * once the synchronous transaction has finished; rollback also rolls back
 * the marker. A committed previous marker cannot be lost by a later rollback.
 * A disconnected/offline process leaves no hints for startup to trust: the
 * existing Work rows are the authority, and startup scans them directly.
 */
export function watchWorkTransitions(db: DatabaseSync, wake: WorkWake): () => void {
  db.exec(`CREATE TEMP TABLE work_wakeup_hint (pending INTEGER PRIMARY KEY CHECK(pending=1)) STRICT;
    CREATE TEMP TABLE work_slot_releases (owner_id TEXT PRIMARY KEY, generation INTEGER NOT NULL) STRICT;`);
  // The existing state-transition trigger already publishes the wake. This
  // companion only makes confirmed local-slot waiters eligible in that same
  // commit. Capacity still has to be admitted on the next worker attempt.
  // Unknown outcomes are not proof of release; never touch their fences or
  // accelerate a provider/daily quota, a session/resource wait or a timer.
  db.exec(`CREATE TEMP TRIGGER work_slot_release AFTER UPDATE OF state ON main.execution_attempts
    WHEN OLD.state IN ('launch_committed','running') AND OLD.occupies_slot=1 AND OLD.domain<>'secretary'
      AND NEW.state IN ('not_started','stopped','completed')
    BEGIN
      UPDATE work_slot_releases SET generation=generation+1 WHERE owner_id=NEW.owner_id;
      INSERT INTO work_slot_releases SELECT NEW.owner_id,1
        WHERE NOT EXISTS (SELECT 1 FROM work_slot_releases WHERE owner_id=NEW.owner_id);
      UPDATE engineering_delivery SET retry_at=NEW.updated_at
        WHERE owner_id=NEW.owner_id AND state='awaiting_resource' AND wait_reason='execution_slot_busy'
          AND retry_at>NEW.updated_at;
    END`);
  const consume = db.prepare('DELETE FROM temp.work_wakeup_hint WHERE pending=1');
  let scheduled = false, watching = true;
  db.function('work_schedule_wakeup_hint', { directOnly: false }, () => {
    if (scheduled || !watching) return null;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      // Never consume uncommitted hints. Production transactions are synchronous.
      // If a manually controlled transaction spans callbacks, the fallback scan
      // still sees its eventual commit and no premature hint can escape it.
      if (watching && !db.isTransaction && consume.run().changes) wake.wake();
    });
    return null;
  });
  for (const [index, [table, event, condition]] of transitions.entries()) {
    db.exec(`CREATE TEMP TRIGGER work_wakeup_${index} AFTER ${event} ON main.${table}
      WHEN ${condition}
      BEGIN
        INSERT INTO work_wakeup_hint SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM work_wakeup_hint);
        SELECT work_schedule_wakeup_hint();
      END`);
  }
  watchedConnections.add(db);
  return () => { watching = false; watchedConnections.delete(db); };
}

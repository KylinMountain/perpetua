import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ManagedTarget } from './backup-managed-targets.js';

export function recoveryState(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='employee_recovery_state'").get()) return;
  return db.prepare(`SELECT incarnation, source_digest AS sourceDigest, restored_at AS restoredAt
    FROM employee_recovery_state WHERE singleton=1`).get();
}

// Used only on a verified, isolated copy before it is exposed at the destination.
export function freezeRestoredDatabase(db: DatabaseSync, sourceDigest: string, targets?: readonly ManagedTarget[]) {
  const incarnation = randomBytes(16).toString('hex');
  const restoredAt = Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS employee_recovery_state (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), incarnation TEXT NOT NULL,
      source_digest TEXT NOT NULL, restored_at INTEGER NOT NULL
    ) STRICT`);
    db.prepare(`INSERT INTO employee_recovery_state VALUES (1,?,?,?)
      ON CONFLICT(singleton) DO UPDATE SET incarnation=excluded.incarnation,
        source_digest=excluded.source_digest,restored_at=excluded.restored_at`).run(incarnation, sourceDigest, restoredAt);
    if (targets) {
      db.exec(`CREATE TABLE employee_recovery_targets (target TEXT NOT NULL CHECK(json_valid(target))) STRICT`);
      const insert = db.prepare('INSERT INTO employee_recovery_targets VALUES (?)');
      for (const target of targets) insert.run(JSON.stringify(target));
    }
    db.exec('COMMIT');
    return { incarnation, sourceDigest, restoredAt };
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

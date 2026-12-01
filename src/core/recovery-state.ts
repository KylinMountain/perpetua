import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ManagedTarget } from './backup-managed-targets.js';

export function recoveryState(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='employee_recovery_state'").get()) return;
  return db.prepare(`SELECT incarnation, source_digest AS sourceDigest, restored_at AS restoredAt
    FROM employee_recovery_state WHERE singleton=1`).get();
}

export function latestRecoveryCheck(db: DatabaseSync, ownerId: string, incarnation: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='employee_recovery_checks'").get()) return;
  return db.prepare(`SELECT id AS checkId,checked_at AS checkedAt,digest FROM employee_recovery_checks
    WHERE owner_id=? AND incarnation=? ORDER BY sequence DESC LIMIT 1`).get(ownerId, incarnation);
}

export function recordRecoveryCheck(db: DatabaseSync, ownerId: string, incarnation: string, report: object) {
  const checkId = randomUUID();
  const checkedAt = Date.now();
  const snapshot = JSON.stringify(report);
  const digest = createHash('sha256').update(snapshot).digest('hex');
  db.exec('BEGIN IMMEDIATE');
  try {
    if (recoveryState(db)?.incarnation !== incarnation) throw new Error('Frozen restore identity changed during review');
    db.exec(`CREATE TABLE IF NOT EXISTS employee_recovery_checks (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, owner_id TEXT NOT NULL, incarnation TEXT NOT NULL,
      checked_at INTEGER NOT NULL, digest TEXT NOT NULL, snapshot TEXT NOT NULL CHECK(json_valid(snapshot))
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS recovery_check_immutable BEFORE UPDATE ON employee_recovery_checks
    BEGIN SELECT RAISE(ABORT,'recovery check is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS recovery_check_retained BEFORE DELETE ON employee_recovery_checks
    BEGIN SELECT RAISE(ABORT,'recovery check is immutable'); END;`);
    db.prepare(`INSERT INTO employee_recovery_checks (id,owner_id,incarnation,checked_at,digest,snapshot) VALUES (?,?,?,?,?,?)`)
      .run(checkId, ownerId, incarnation, checkedAt, digest, snapshot);
    db.exec('COMMIT');
    return { checkId, checkedAt, digest };
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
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

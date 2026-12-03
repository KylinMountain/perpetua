import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type NotificationTransport = (title: string, body: string) => Promise<void>;
export type NotificationState = 'pending' | 'sending' | 'accepted' | 'failed' | 'suppressed' | 'unknown';
export type NotificationDelivery = {
  feedSequence: number; kind: 'immediate' | 'morning' | 'evening'; feedCreatedAt: number; state: NotificationState;
  title: string | null; body: string | null; attempts: number; cycleAttempts: number; nextAttemptAt: number | null;
  lastError: string | null; suppressionReason: string | null; acceptedAt: number | null;
  createdAt: number; updatedAt: number;
};
export type NotificationAttempt = {
  attempt: number; startedAt: number; finishedAt: number | null; state: 'sending' | 'accepted' | 'failed' | 'unknown';
  error: string | null;
};

/** An adapter may distinguish a permanent rejection from an indeterminate external result. */
export class NotificationDeliveryError extends Error {
  constructor(readonly outcome: 'retryable' | 'permanent' | 'unknown', message: string) { super(message); }
}

const retryDelays = [30_000, 2 * 60_000, 10 * 60_000];
const columns = `feed_sequence AS feedSequence,kind,feed_created_at AS feedCreatedAt,state,title,body,attempts,
  cycle_attempts AS cycleAttempts,next_attempt_at AS nextAttemptAt,last_error AS lastError,
  suppression_reason AS suppressionReason,accepted_at AS acceptedAt,created_at AS createdAt,updated_at AS updatedAt`;
const validSequence = (value: number) => Number.isSafeInteger(value) && value > 0;

/**
 * The feed cursor records capture, never delivery. Each captured entry has its own durable outcome and retry time.
 * A successful adapter call means channel acceptance only; desktop adapters cannot prove display or readership.
 */
export class NotificationDeliveries {
  constructor(private readonly db: DatabaseSync, private readonly ownerId: string,
    private readonly config: { notify: NotificationTransport; now?: () => number; timeoutMs?: number }) {}

  private now() { return (this.config.now ?? Date.now)(); }

  private transaction<T>(operation: () => T): T {
    if (this.db.isTransaction) return operation();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  capture(): { initialized: boolean; captured: number } {
    return this.transaction(() => {
      const cursor = this.db.prepare('SELECT last_sequence,last_immediate_sequence FROM secretary_notifications WHERE owner_id=?')
        .get(this.ownerId) as { last_sequence: number; last_immediate_sequence: number } | undefined;
      if (!cursor) {
        const last = Number(this.db.prepare('SELECT coalesce(max(sequence),0) AS sequence FROM secretary_feed WHERE owner_id=?')
          .get(this.ownerId)?.sequence);
        // Preserve the existing first-start policy: historic workbench entries are not all announced on installation.
        this.db.prepare('INSERT INTO secretary_notifications(owner_id,last_sequence,last_immediate_sequence) VALUES (?,?,?)')
          .run(this.ownerId, last, last);
        return { initialized: true, captured: 0 };
      }
      const rows = this.db.prepare(`SELECT sequence,kind,created_at FROM secretary_feed WHERE owner_id=?
        AND ((kind='immediate' AND sequence>?) OR (kind IN ('morning','evening') AND sequence>?))
        ORDER BY kind='immediate' DESC,sequence LIMIT 100`).all(this.ownerId, cursor.last_immediate_sequence, cursor.last_sequence) as
        Array<{ sequence: number; kind: NotificationDelivery['kind']; created_at: number }>;
      const insert = this.db.prepare(`INSERT INTO secretary_notification_deliveries
        (owner_id,feed_sequence,kind,feed_created_at,state,next_attempt_at,created_at,updated_at)
        VALUES (?,?,?,?,'pending',?,?,?) ON CONFLICT(owner_id,feed_sequence) DO NOTHING`);
      const now = this.now();
      for (const row of rows) {
        insert.run(this.ownerId, row.sequence, row.kind, row.created_at, now, now, now);
        if (row.kind === 'immediate') cursor.last_immediate_sequence = row.sequence;
        else cursor.last_sequence = row.sequence;
      }
      // Queue insertion and cursor movement commit together, including when a waiting brief is captured first.
      this.db.prepare('UPDATE secretary_notifications SET last_sequence=?,last_immediate_sequence=? WHERE owner_id=?')
        .run(cursor.last_sequence, cursor.last_immediate_sequence, this.ownerId);
      return { initialized: false, captured: rows.length };
    });
  }

  recover(): boolean {
    return this.transaction(() => {
      const now = this.now();
      const expired = this.db.prepare(`SELECT feed_sequence,claim_token FROM secretary_notification_deliveries
        WHERE owner_id=? AND state='sending' AND lease_until<=?`).all(this.ownerId, now) as
        Array<{ feed_sequence: number; claim_token: string }>;
      for (const row of expired) {
        this.db.prepare(`UPDATE secretary_notification_deliveries SET state='unknown',next_attempt_at=NULL,
          last_error='notification_attempt_interrupted',lease_until=NULL,updated_at=? WHERE owner_id=? AND feed_sequence=?`)
          .run(now, this.ownerId, row.feed_sequence);
        this.db.prepare(`UPDATE secretary_notification_attempts SET state='unknown',finished_at=?,
          error='notification_attempt_interrupted' WHERE attempt_id=? AND state='sending'`).run(now, row.claim_token);
      }
      // An interrupted command may have reached the OS. Without a receipt, automatic replay could show it twice.
      return expired.length > 0;
    });
  }

  ready(): NotificationDelivery[] {
    return this.db.prepare(`SELECT ${columns} FROM secretary_notification_deliveries WHERE owner_id=?
      AND state='pending' AND next_attempt_at<=? ORDER BY kind='immediate' DESC,feed_sequence LIMIT 100`)
      .all(this.ownerId, this.now()) as unknown as NotificationDelivery[];
  }

  list(limit = 50): NotificationDelivery[] {
    const size = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
    return this.db.prepare(`SELECT ${columns} FROM secretary_notification_deliveries
      WHERE owner_id=? ORDER BY CASE WHEN state IN ('failed','unknown') THEN 0
        WHEN state IN ('pending','sending') THEN 1 ELSE 2 END,feed_sequence DESC LIMIT ?`)
      .all(this.ownerId, size) as unknown as NotificationDelivery[];
  }

  attempts(feedSequence: number): NotificationAttempt[] {
    if (!validSequence(feedSequence)) return [];
    return this.db.prepare(`SELECT attempt_no AS attempt,started_at AS startedAt,finished_at AS finishedAt,state,error
      FROM secretary_notification_attempts WHERE owner_id=? AND feed_sequence=? ORDER BY attempt_no`)
      .all(this.ownerId, feedSequence) as unknown as NotificationAttempt[];
  }

  retry(feedSequence: number): NotificationDelivery | undefined {
    if (!validSequence(feedSequence)) return;
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT ${columns} FROM secretary_notification_deliveries WHERE owner_id=? AND feed_sequence=?`)
        .get(this.ownerId, feedSequence) as NotificationDelivery | undefined;
      if (!row) return;
      // Repeating an already queued retry is harmless. Accepted and policy-suppressed entries are not replayed.
      if (row.state === 'pending') return row;
      if (row.state !== 'failed' && row.state !== 'unknown') return;
      const now = this.now();
      this.db.prepare(`UPDATE secretary_notification_deliveries SET state='pending',cycle_attempts=0,next_attempt_at=?,
        last_error=NULL,claim_token=NULL,lease_until=NULL,updated_at=? WHERE owner_id=? AND feed_sequence=?`)
        .run(now, now, this.ownerId, feedSequence);
      return this.db.prepare(`SELECT ${columns} FROM secretary_notification_deliveries WHERE owner_id=? AND feed_sequence=?`)
        .get(this.ownerId, feedSequence) as NotificationDelivery;
    });
  }

  suppress(feedSequence: number, reason: 'quiet_hours' | 'empty' | 'disabled' | 'decision_not_open'): boolean {
    return Number(this.db.prepare(`UPDATE secretary_notification_deliveries SET state='suppressed',suppression_reason=?,
      next_attempt_at=NULL,updated_at=? WHERE owner_id=? AND feed_sequence=? AND state='pending'`)
      .run(reason, this.now(), this.ownerId, feedSequence).changes) === 1;
  }

  async send(feedSequence: number, payload: { title: string; body: string }): Promise<boolean> {
    const timeoutMs = Math.min(60_000, Math.max(1, this.config.timeoutMs ?? 15_000));
    const claim = this.transaction(() => {
      const now = this.now();
      const id = randomUUID();
      const row = this.db.prepare(`UPDATE secretary_notification_deliveries SET state='sending',attempts=attempts+1,
        cycle_attempts=cycle_attempts+1,title=coalesce(title,?),body=coalesce(body,?),claim_token=?,lease_until=?,
        next_attempt_at=NULL,updated_at=? WHERE owner_id=? AND feed_sequence=? AND state='pending' AND next_attempt_at<=?
        RETURNING attempts,cycle_attempts,title,body`)
        .get(payload.title, payload.body, id, now + Math.max(30_000, 2 * timeoutMs), now, this.ownerId, feedSequence, now) as
        { attempts: number; cycle_attempts: number; title: string; body: string } | undefined;
      if (!row) return;
      this.db.prepare(`INSERT INTO secretary_notification_attempts
        (owner_id,feed_sequence,attempt_no,attempt_id,started_at,state) VALUES (?,?,?,?,?,'sending')`)
        .run(this.ownerId, feedSequence, row.attempts, id, now);
      return { ...row, id };
    });
    if (!claim) return false;
    let error: unknown;
    let succeeded = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => this.config.notify(claim.title, claim.body)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new NotificationDeliveryError('unknown', 'notification_transport_timeout')), timeoutMs);
        }),
      ]);
      succeeded = true;
    } catch (cause) { error = cause; }
    finally { if (timer) clearTimeout(timer); }
    this.transaction(() => {
      const now = this.now();
      const outcome = error instanceof NotificationDeliveryError ? error.outcome : 'retryable';
      const reason = succeeded ? null : (error instanceof Error ? error.message : String(error)).slice(0, 2000);
      const delay = outcome === 'retryable' ? retryDelays[claim.cycle_attempts - 1] : undefined;
      const state = succeeded ? 'accepted' : outcome === 'unknown' ? 'unknown' : delay === undefined ? 'failed' : 'pending';
      const changed = this.db.prepare(`UPDATE secretary_notification_deliveries SET state=?,next_attempt_at=?,last_error=?,
        accepted_at=?,lease_until=NULL,updated_at=? WHERE owner_id=? AND feed_sequence=?
        AND claim_token=? AND state IN ('sending','unknown')`)
        .run(state, state === 'pending' ? now + delay! : null, reason, succeeded ? now : null,
          now, this.ownerId, feedSequence, claim.id).changes;
      if (Number(changed) === 1) this.db.prepare(`UPDATE secretary_notification_attempts SET state=?,finished_at=?,error=?
        WHERE attempt_id=?`).run(succeeded ? 'accepted' : outcome === 'unknown' ? 'unknown' : 'failed', now, reason, claim.id);
    });
    return true;
  }
}

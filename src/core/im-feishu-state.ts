// Feishu-specific recovery state. Transport credentials remain in the settings file.
import type { DatabaseSync } from 'node:sqlite';
import type { SecretaryImage } from './secretary-agent.js';

export type FeishuAttachments = { messageId: string; fileKeys: string[] };
export type InboundState = 'waiting' | 'ready' | 'dispatched' | 'blocked';
export type InboundRow = { eventId: string; text: string; attachments: string | null; state: InboundState; attempts: number; nextAttemptAt: number };
export type UrgentState = 'sending' | 'accepted' | 'unknown' | 'suppressed';
type Scope = { ownerId: string; binding: string };

export class FeishuState {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS im_feishu_inbound (
        owner_id TEXT NOT NULL, binding TEXT NOT NULL, event_id TEXT NOT NULL,
        text TEXT NOT NULL, attachments TEXT CHECK(attachments IS NULL OR json_valid(attachments)),
        state TEXT NOT NULL CHECK(state IN ('waiting','ready','dispatched','blocked')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0), next_attempt_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, PRIMARY KEY(owner_id,binding,event_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS im_feishu_inbound_due
        ON im_feishu_inbound(owner_id,binding,state,next_attempt_at);
      CREATE TABLE IF NOT EXISTS im_feishu_inbound_images (
        owner_id TEXT NOT NULL, binding TEXT NOT NULL, event_id TEXT NOT NULL, position INTEGER NOT NULL,
        mime TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY(owner_id,binding,event_id,position)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS im_feishu_urgent (
        owner_id TEXT NOT NULL, binding TEXT NOT NULL, feed_sequence INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('sending','accepted','unknown','suppressed')),
        updated_at INTEGER NOT NULL, PRIMARY KEY(owner_id,binding,feed_sequence)
      ) STRICT;
    `);
  }

  private transaction(fn: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try { fn(); this.db.exec('COMMIT'); } catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); throw error; }
  }

  recordInbound(scope: Scope, eventId: string, text: string, attachments: string | null, now: number): InboundRow | undefined {
    this.db.prepare(`INSERT INTO im_feishu_inbound(owner_id,binding,event_id,text,attachments,state,next_attempt_at,updated_at)
      VALUES (?,?,?,?,?,'waiting',?,?) ON CONFLICT(owner_id,binding,event_id) DO NOTHING`)
      .run(scope.ownerId, scope.binding, eventId, text, attachments, now, now);
    const row = this.db.prepare(`SELECT event_id AS eventId,text,attachments,state,attempts,next_attempt_at AS nextAttemptAt FROM im_feishu_inbound
      WHERE owner_id=? AND binding=? AND event_id=?`).get(scope.ownerId, scope.binding, eventId) as InboundRow | undefined;
    return row?.text === text && row.attachments === attachments ? row : undefined;
  }

  due(scope: Scope, now: number): InboundRow | undefined {
    return this.db.prepare(`SELECT event_id AS eventId,text,attachments,state,attempts,next_attempt_at AS nextAttemptAt FROM im_feishu_inbound
      WHERE owner_id=? AND binding=? AND state IN ('waiting','ready') AND next_attempt_at<=?
      ORDER BY updated_at,event_id LIMIT 1`).get(scope.ownerId, scope.binding, now) as InboundRow | undefined;
  }

  defer(scope: Scope, eventId: string, now: number, delay: number | undefined) {
    this.db.prepare(`UPDATE im_feishu_inbound SET state=?,attempts=attempts+1,next_attempt_at=?,updated_at=?
      WHERE owner_id=? AND binding=? AND event_id=? AND state='waiting'`)
      .run(delay === undefined ? 'blocked' : 'waiting', now + (delay ?? 0), now, scope.ownerId, scope.binding, eventId);
  }

  saveInboundBytes(scope: Scope, eventId: string, now: number, images: readonly SecretaryImage[]) {
    this.transaction(() => {
      const held = this.db.prepare(`UPDATE im_feishu_inbound SET state='ready',attempts=0,next_attempt_at=?,updated_at=?
        WHERE owner_id=? AND binding=? AND event_id=? AND state='waiting'`).run(now, now, scope.ownerId, scope.binding, eventId);
      if (!held.changes) return;
      const insert = this.db.prepare('INSERT INTO im_feishu_inbound_images VALUES (?,?,?,?,?,?)');
      images.forEach((image, i) => insert.run(scope.ownerId, scope.binding, eventId, i, image.mime, image.data));
    });
  }

  bytes(scope: Scope, eventId: string): SecretaryImage[] {
    const rows = this.db.prepare(`SELECT mime,data FROM im_feishu_inbound_images
      WHERE owner_id=? AND binding=? AND event_id=? ORDER BY position`).all(scope.ownerId, scope.binding, eventId) as
      unknown as { mime: SecretaryImage['mime']; data: Uint8Array }[];
    return rows.map(row => ({ mime: row.mime, data: Buffer.from(row.data) }));
  }

  deferAdmission(scope: Scope, eventId: string, now: number, delay: number) {
    this.db.prepare(`UPDATE im_feishu_inbound SET attempts=attempts+1,next_attempt_at=?,updated_at=?
      WHERE owner_id=? AND binding=? AND event_id=? AND state='ready'`)
      .run(now + delay, now, scope.ownerId, scope.binding, eventId);
  }

  finishInbound(scope: Scope, eventId: string, now: number, accepted: boolean) {
    this.transaction(() => {
      const finished = this.db.prepare(`UPDATE im_feishu_inbound SET state=?,updated_at=?
        WHERE owner_id=? AND binding=? AND event_id=? AND state='ready'`)
        .run(accepted ? 'dispatched' : 'blocked', now, scope.ownerId, scope.binding, eventId);
      if (finished.changes) this.db.prepare('DELETE FROM im_feishu_inbound_images WHERE owner_id=? AND binding=? AND event_id=?')
        .run(scope.ownerId, scope.binding, eventId);
    });
  }

  urgentNext(scope: Scope, after: number, recentSince: number): number | undefined {
    const row = this.db.prepare(`SELECT f.sequence FROM secretary_feed f WHERE f.owner_id=? AND f.kind='immediate'
      AND f.sequence>? AND f.created_at>? AND NOT EXISTS (SELECT 1 FROM im_feishu_urgent u WHERE u.owner_id=f.owner_id
        AND u.binding=? AND u.feed_sequence=f.sequence)
      ORDER BY f.sequence LIMIT 1`).get(scope.ownerId, after, recentSince, scope.binding);
    return row ? Number(row.sequence) : undefined;
  }

  claimUrgent(scope: Scope, sequence: number, now: number, state: 'sending' | 'suppressed') {
    return Boolean(this.db.prepare(`INSERT INTO im_feishu_urgent VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING`)
      .run(scope.ownerId, scope.binding, sequence, state, now).changes);
  }

  completeUrgent(scope: Scope, sequence: number, now: number, state: 'accepted' | 'unknown') {
    this.db.prepare(`UPDATE im_feishu_urgent SET state=?,updated_at=?
      WHERE owner_id=? AND binding=? AND feed_sequence=? AND state='sending'`)
      .run(state, now, scope.ownerId, scope.binding, sequence);
  }

  recoverUrgent(scope: Scope, now: number) {
    // A send left behind after a crash might already be on the phone. Do not replay it.
    this.db.prepare(`UPDATE im_feishu_urgent SET state='unknown',updated_at=?
      WHERE owner_id=? AND binding=? AND state='sending' AND updated_at<=?`)
      .run(now, scope.ownerId, scope.binding, now - 120_000);
  }

  problems(scope: Scope) {
    const blocked = this.db.prepare(`SELECT count(*) AS n FROM im_feishu_inbound WHERE owner_id=? AND binding=? AND state='blocked'`)
      .get(scope.ownerId, scope.binding);
    const retrying = this.db.prepare(`SELECT count(*) AS n FROM im_feishu_inbound
      WHERE owner_id=? AND binding=? AND state='waiting' AND attempts>0`).get(scope.ownerId, scope.binding);
    const retryingAdmission = this.db.prepare(`SELECT count(*) AS n FROM im_feishu_inbound
      WHERE owner_id=? AND binding=? AND state='ready' AND attempts>0`).get(scope.ownerId, scope.binding);
    const unknown = this.db.prepare(`SELECT count(*) AS n FROM im_feishu_urgent WHERE owner_id=? AND binding=? AND state='unknown'`)
      .get(scope.ownerId, scope.binding);
    return { blocked:Number(blocked?.n ?? 0), retrying:Number(retrying?.n ?? 0),
      retryingAdmission:Number(retryingAdmission?.n ?? 0), unknown:Number(unknown?.n ?? 0) };
  }
}

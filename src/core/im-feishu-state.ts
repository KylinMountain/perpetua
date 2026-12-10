// Feishu-specific recovery state. Transport credentials remain in the settings file.
import type { DatabaseSync } from 'node:sqlite';
import type { SecretaryImage } from './secretary-agent.js';

export type FeishuAttachments = { messageId: string; fileKeys: string[] };
export type InboundState = 'waiting' | 'ready' | 'dispatched' | 'blocked';
export type InboundRow = { eventId: string; text: string; attachments: string | null; state: InboundState; attempts: number; nextAttemptAt: number };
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
      CREATE INDEX IF NOT EXISTS im_feishu_inbound_provider
        ON im_feishu_inbound(owner_id,binding,json_extract(attachments,'$.eventId'));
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

  private transaction<T>(fn: () => T):T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value=fn();this.db.exec('COMMIT');return value; }
    catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); throw error; }
  }

  /** Feishu om_* identifies the provider message, even if the adapter later
   * learns a different root. Keep original authorized address and payload.
   * Older app versions used a thread-derived staging key; find that original
   * row before trying the new stable event key. Never reinterpret conflicts. */
  recordProviderInbound(scope:Scope,providerEvent:string,eventKey:string,text:string,metadata:string,now:number) {
    return this.transaction(()=>{
      const old=this.db.prepare(`SELECT event_id AS eventId,text,attachments,state,attempts,next_attempt_at AS nextAttemptAt
        FROM im_feishu_inbound WHERE owner_id=? AND binding=? AND json_extract(attachments,'$.eventId')=?
        ORDER BY state='dispatched' DESC,rowid LIMIT 2`).all(scope.ownerId,scope.binding,providerEvent) as unknown as InboundRow[];
      if (old.length) return old.length===1 && old[0]!.text===text && old[0]!.attachments===metadata ? old[0] : undefined;
      return this.recordInbound(scope,eventKey,text,metadata,now);
    });
  }

  recordInbound(scope: Scope, eventId: string, text: string, attachments: string | null, now: number): InboundRow | undefined {
    this.db.prepare(`INSERT INTO im_feishu_inbound(owner_id,binding,event_id,text,attachments,state,next_attempt_at,updated_at)
      VALUES (?,?,?,?,?,'waiting',?,?) ON CONFLICT(owner_id,binding,event_id) DO NOTHING`)
      .run(scope.ownerId, scope.binding, eventId, text, attachments, now, now);
    const row = this.inbound(scope,eventId);
    return row?.text === text && row.attachments === attachments ? row : undefined;
  }

  inbound(scope: Scope,eventId: string): InboundRow|undefined {
    return this.db.prepare(`SELECT event_id AS eventId,text,attachments,state,attempts,next_attempt_at AS nextAttemptAt FROM im_feishu_inbound
      WHERE owner_id=? AND binding=? AND event_id=?`).get(scope.ownerId,scope.binding,eventId) as InboundRow|undefined;
  }

  due(scope: Scope, now: number): InboundRow | undefined {
    return this.db.prepare(`SELECT i.event_id AS eventId,i.text,i.attachments,i.state,i.attempts,i.next_attempt_at AS nextAttemptAt
      FROM im_feishu_inbound i WHERE i.owner_id=? AND i.binding=? AND i.state IN ('waiting','ready') AND i.next_attempt_at<=?
      AND (coalesce(json_extract(i.attachments,'$.eventId'),'') NOT GLOB 'om_*' OR NOT EXISTS (
        SELECT 1 FROM im_feishu_inbound original WHERE original.owner_id=i.owner_id AND original.binding=i.binding
        AND json_extract(original.attachments,'$.eventId')=json_extract(i.attachments,'$.eventId')
        AND (original.state='dispatched' OR original.rowid<i.rowid)))
      ORDER BY i.updated_at,i.event_id LIMIT 1`).get(scope.ownerId,scope.binding,now) as InboundRow|undefined;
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
      AND NOT EXISTS(SELECT 1 FROM pika_channel_deliveries a WHERE a.owner_id=f.owner_id AND a.channel='feishu'
        AND a.kind='urgent' AND a.fact_id=CAST(f.sequence AS TEXT))
      ORDER BY f.sequence LIMIT 1`).get(scope.ownerId, after, recentSince, scope.binding);
    return row ? Number(row.sequence) : undefined;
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

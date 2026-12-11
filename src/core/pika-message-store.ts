import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export type MessageSource = Readonly<{ channel: 'web' | 'feishu'; account: string; binding: string; thread: string; eventId: string;
  /** Provider's quoted parent, not the conversation root or the reply target. */
  quotedEventId?:string }>;
export type DeliveryScope = Pick<MessageSource,'channel'|'account'|'binding'|'thread'> & { ownerId: string };
export type DeliveryKind = 'reply' | 'brief' | 'urgent';
type DeliveryOutcome = 'accepted' | 'unknown' | 'suppressed';

export const pikaMessageMigration = `
  CREATE TABLE pika_message_sources (
    owner_id TEXT NOT NULL, channel TEXT NOT NULL CHECK(channel IN ('web','feishu')),
    account TEXT NOT NULL, binding TEXT NOT NULL, thread TEXT NOT NULL, event_id TEXT NOT NULL,
    message_id TEXT NOT NULL, payload_digest TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,channel,account,binding,thread,event_id), UNIQUE(owner_id,message_id)
  ) STRICT;
  CREATE TABLE pika_channel_deliveries (
    owner_id TEXT NOT NULL, channel TEXT NOT NULL CHECK(channel IN ('web','feishu')),
    kind TEXT NOT NULL CHECK(kind IN ('reply','brief','urgent')), fact_id TEXT NOT NULL,
    account TEXT NOT NULL, binding TEXT NOT NULL, thread TEXT NOT NULL, payload_digest TEXT NOT NULL,
    attempt_id TEXT NOT NULL UNIQUE, state TEXT NOT NULL CHECK(state IN ('sending','accepted','unknown','suppressed')),
    started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,channel,kind,fact_id)
  ) STRICT;
  CREATE INDEX pika_channel_delivery_state ON pika_channel_deliveries(owner_id,channel,binding,state);
  CREATE TABLE pika_explicit_work (
    owner_id TEXT NOT NULL, message_id TEXT NOT NULL, operation_id TEXT NOT NULL,
    input TEXT NOT NULL CHECK(json_valid(input)),
    state TEXT NOT NULL CHECK(state IN ('queued','checking','done','unknown')),
    claim_token TEXT, lease_until INTEGER, next_check_at INTEGER NOT NULL, checks INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(owner_id,operation_id), UNIQUE(owner_id,message_id),
    FOREIGN KEY(owner_id,message_id) REFERENCES secretary_messages(owner_id,id)
  ) STRICT;
  CREATE INDEX pika_explicit_work_due ON pika_explicit_work(owner_id,state,next_check_at,lease_until);
`;

export const pikaMessageQuoteMigration = `
  CREATE TABLE pika_message_quotes (
    owner_id TEXT NOT NULL, message_id TEXT NOT NULL, quoted_event_id TEXT NOT NULL,
    PRIMARY KEY(owner_id,message_id),
    FOREIGN KEY(owner_id,message_id) REFERENCES pika_message_sources(owner_id,message_id)
  ) STRICT;
`;
export const pikaProviderReceiptMigration = `
  CREATE TABLE pika_channel_provider_receipts (
    attempt_id TEXT PRIMARY KEY, provider_message_id TEXT NOT NULL,
    FOREIGN KEY(attempt_id) REFERENCES pika_channel_deliveries(attempt_id)
  ) STRICT;
  CREATE INDEX pika_provider_message_receipt ON pika_channel_provider_receipts(provider_message_id);
`;
export const pikaWebOnlyRelayMigration = `
  CREATE TABLE pika_web_only_relays (
    owner_id TEXT NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY(owner_id,message_id),
    FOREIGN KEY(owner_id,message_id) REFERENCES secretary_messages(owner_id,id)
  ) STRICT;
`;

export function scopedMessageId(source: MessageSource) {
  return source.channel === 'web' ? source.eventId
    : 'feishu-' + digest([source.channel,source.account,source.binding,source.thread,source.eventId]);
}
export function webMessageSource(ownerId: string, messageId: string): MessageSource {
  return { channel:'web', account:ownerId, binding:'owner-workbench-v1', thread:'owner', eventId:messageId };
}
export function messageFingerprint(text: string, images: readonly { mime:string; data: Uint8Array }[]) {
  return digest([text,images.map(image=>[image.mime,createHash('sha256').update(image.data).digest('hex')])]);
}

/** Inbound scope survives recovery/the domain command; channel acceptance is never the source of ticket completion. */
export class PikaMessageStore {
  constructor(private readonly db: DatabaseSync) {}

  bindInbox(ownerId: string, source: MessageSource, messageId: string, fingerprint: string, now: number): boolean {
    const quoted=source.quotedEventId;
    if (quoted!==undefined && (source.channel!=='feishu' || !/^om_[A-Za-z0-9_-]{1,180}$/.test(quoted))) return false;
    if (source.channel==='feishu' && /^om_[A-Za-z0-9_-]{1,180}$/.test(source.eventId) && this.db.prepare(`
      SELECT 1 FROM pika_message_sources WHERE owner_id=? AND channel='feishu' AND account=? AND binding=?
      AND event_id=? AND (thread<>? OR message_id<>?) LIMIT 1`)
      .get(ownerId,source.account,source.binding,source.eventId,source.thread,messageId)) return false;
    const inserted=this.db.prepare(`INSERT INTO pika_message_sources VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT DO NOTHING`).run(ownerId,source.channel,source.account,source.binding,source.thread,source.eventId,messageId,fingerprint,now);
    if (inserted.changes && quoted!==undefined) this.db.prepare('INSERT INTO pika_message_quotes VALUES (?,?,?)').run(ownerId,messageId,quoted);
    const prior = this.db.prepare(`SELECT message_id,payload_digest FROM pika_message_sources WHERE owner_id=?
      AND channel=? AND account=? AND binding=? AND thread=? AND event_id=?`)
      .get(ownerId,source.channel,source.account,source.binding,source.thread,source.eventId);
    return prior?.message_id===messageId && prior.payload_digest===fingerprint && this.quotedEvent(ownerId,messageId)===quoted;
  }

  quotedEvent(ownerId:string,messageId:string):string|undefined {
    const value=this.db.prepare('SELECT quoted_event_id FROM pika_message_quotes WHERE owner_id=? AND message_id=?').get(ownerId,messageId)?.quoted_event_id;
    return typeof value==='string' ? value : undefined;
  }

  /** Quote one previously admitted owner message or one authenticated primary
   * bot receipt, never a provider lookup, assistant prose, or a different DM.
   * The reply receipt can identify the corresponding owner request and tickets,
   * not the old model's claimed facts or execution authority. */
  quotedReference(ownerId:string,messageId:string) {
    const matches=this.db.prepare(`WITH current AS (
      SELECT s.owner_id,s.account,s.binding,s.thread,q.quoted_event_id,m.rowid AS ordinal
      FROM pika_message_sources s JOIN pika_message_quotes q ON s.owner_id=q.owner_id AND s.message_id=q.message_id
      JOIN secretary_messages m ON m.owner_id=s.owner_id AND m.id=s.message_id AND m.origin='owner'
      WHERE s.owner_id=? AND s.message_id=? AND s.channel='feishu'
    ), found AS (
      SELECT m.id,m.text,'owner' AS source FROM current c JOIN pika_message_sources s ON s.owner_id=c.owner_id
        AND s.channel='feishu' AND s.account=c.account AND s.binding=c.binding AND s.thread=c.thread AND s.event_id=c.quoted_event_id
      JOIN secretary_messages m ON m.owner_id=s.owner_id AND m.id=s.message_id AND m.origin='owner' AND m.rowid<c.ordinal
      UNION ALL
      SELECT m.id,m.text,'assistant' AS source FROM current c
      JOIN pika_channel_deliveries d ON d.owner_id=c.owner_id AND d.channel='feishu' AND d.account=c.account AND d.binding=c.binding
        AND d.thread=c.thread AND d.kind='reply' AND d.state='accepted'
      JOIN pika_channel_provider_receipts pr ON pr.attempt_id=d.attempt_id AND pr.provider_message_id=c.quoted_event_id
      JOIN pika_message_sources s ON s.owner_id=d.owner_id AND s.message_id=d.fact_id AND s.channel=d.channel
        AND s.account=d.account AND s.binding=d.binding AND s.thread=d.thread
      JOIN secretary_messages m ON m.owner_id=s.owner_id AND m.id=s.message_id AND m.origin='owner' AND m.rowid<c.ordinal
    ) SELECT id,text,source,(SELECT quoted_event_id FROM current) AS quoted_event_id FROM found LIMIT 2`).all(ownerId,messageId);
    if (matches.length!==1) return;
    const anchor=matches[0]!;
    const related=this.db.prepare(`SELECT DISTINCT t.key AS key FROM secretary_tool_receipts r
      JOIN tickets t ON t.owner_id=r.owner_id AND t.key=json_extract(r.response,'$.ticketKey')
      WHERE r.owner_id=? AND r.message_id=? AND r.state='completed' AND json_type(r.response,'$.ok')='true'
      ORDER BY t.key LIMIT 8`).all(ownerId,anchor.id!);
    return {quotedEventId:String(anchor.quoted_event_id),source:anchor.source==='assistant'?'assistant':'owner',
      ownerWords:String(anchor.text).slice(0,1000),ticketKeys:related.map(row=>String(row.key))};
  }

  /** Only one attempt starts per logical fact. This row does not represent transport acceptance or a user's read. */
  claimDelivery(scope: DeliveryScope, kind: DeliveryKind, factId: string, text: string, now: number,
    state: 'sending'|'suppressed' = 'sending') {
    const attemptId=randomUUID();
    return this.db.prepare(`INSERT INTO pika_channel_deliveries VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT DO NOTHING`).run(scope.ownerId,scope.channel,kind,factId,scope.account,scope.binding,scope.thread,digest(text),attemptId,state,now,now)
      .changes ? attemptId : undefined;
  }

  settleDelivery(scope: DeliveryScope, attemptId: string, outcome: DeliveryOutcome, now: number, providerMessageId?:string): boolean {
    const settle=()=>Boolean(this.db.prepare(`UPDATE pika_channel_deliveries SET state=?,updated_at=?
      WHERE owner_id=? AND channel=? AND account=? AND binding=? AND thread=? AND attempt_id=? AND state='sending'`)
      .run(outcome,now,scope.ownerId,scope.channel,scope.account,scope.binding,scope.thread,attemptId).changes);
    if (outcome!=='accepted' || scope.channel!=='feishu' || !providerMessageId || !/^om_[A-Za-z0-9_-]{1,180}$/.test(providerMessageId)) return settle();
    const save=()=>{
      if (!settle()) return false;
      this.db.prepare('INSERT INTO pika_channel_provider_receipts VALUES (?,?)').run(attemptId,providerMessageId);
      return true;
    };
    if (this.db.isTransaction) return save();
    this.db.exec('BEGIN IMMEDIATE');
    try { const changed=save();this.db.exec('COMMIT');return changed; }
    catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK');throw error; }
  }

  recoverDeliveries(ownerId: string, channel: MessageSource['channel'], now: number) {
    this.db.prepare(`UPDATE pika_channel_deliveries SET state='unknown',updated_at=?
      WHERE owner_id=? AND channel=? AND state='sending' AND started_at<=?`).run(now,ownerId,channel,now-120_000);
  }

  receiptFor(ownerId: string, kind: DeliveryKind, factId: string) {
    return this.db.prepare(`SELECT channel,attempt_id AS attemptId,state,started_at AS startedAt,updated_at AS updatedAt
      FROM pika_channel_deliveries WHERE owner_id=? AND kind=? AND fact_id=? ORDER BY channel`).all(ownerId,kind,factId);
  }

  unresolvedDeliveries(ownerId: string, channel: MessageSource['channel']) {
    return Number(this.db.prepare(`SELECT count(*) AS n FROM pika_channel_deliveries
      WHERE owner_id=? AND channel=? AND state='unknown'`).get(ownerId,channel)?.n ?? 0);
  }
}

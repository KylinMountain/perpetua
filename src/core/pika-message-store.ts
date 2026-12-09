import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export type MessageSource = Readonly<{ channel: 'web' | 'feishu'; account: string; binding: string; thread: string; eventId: string }>;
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
    this.db.prepare(`INSERT INTO pika_message_sources VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT DO NOTHING`).run(ownerId,source.channel,source.account,source.binding,source.thread,source.eventId,messageId,fingerprint,now);
    const prior = this.db.prepare(`SELECT message_id,payload_digest FROM pika_message_sources WHERE owner_id=?
      AND channel=? AND account=? AND binding=? AND thread=? AND event_id=?`)
      .get(ownerId,source.channel,source.account,source.binding,source.thread,source.eventId);
    return prior?.message_id===messageId && prior.payload_digest===fingerprint;
  }

  /** Only one attempt starts per logical fact. This row does not represent transport acceptance or a user's read. */
  claimDelivery(scope: DeliveryScope, kind: DeliveryKind, factId: string, text: string, now: number,
    state: 'sending'|'suppressed' = 'sending') {
    const attemptId=randomUUID();
    return this.db.prepare(`INSERT INTO pika_channel_deliveries VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT DO NOTHING`).run(scope.ownerId,scope.channel,kind,factId,scope.account,scope.binding,scope.thread,digest(text),attemptId,state,now,now)
      .changes ? attemptId : undefined;
  }

  settleDelivery(scope: DeliveryScope, attemptId: string, outcome: DeliveryOutcome, now: number): boolean {
    return Boolean(this.db.prepare(`UPDATE pika_channel_deliveries SET state=?,updated_at=?
      WHERE owner_id=? AND channel=? AND account=? AND binding=? AND thread=? AND attempt_id=? AND state='sending'`)
      .run(outcome,now,scope.ownerId,scope.channel,scope.account,scope.binding,scope.thread,attemptId).changes);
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

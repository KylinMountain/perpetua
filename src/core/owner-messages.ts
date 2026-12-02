import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ownerCommandSchema, timeAfter } from './domain.js';
import type { ownerMessageSchema, Decision, OwnerCommand } from './domain.js';
import type { z } from 'zod';

type Message = z.infer<typeof ownerMessageSchema>;
const hashed = (text: string) => createHash('sha256').update(text).digest('hex');
type MessageRow = { sequence: number; messageId: string; threadId: string; textDigest: string; projectCandidates: string;
  attachmentDigests: string; createdAt: number; clarificationReason: string | null; proposal: string | null;
  proposalDigest: string | null; expiresAt: number | null; supersededBy: string | null; decisionId: string | null;
  verdict: Decision['verdict'] | null; reason: string | null;
  state: 'superseded' | 'confirmed' | 'expired' | 'awaiting_confirmation' | 'needs_clarification' };

export function ownerMessageReceipt(db: DatabaseSync, ownerId: string, messageId: string, now: number) {
  return ownerMessages(db, ownerId, 0, 1, false, now, messageId)[0];
}

export function recordOwnerMessage(db: DatabaseSync, ownerId: string, message: Message, now: number) {
  const { messageId, threadId, clarifiesMessageId, intent, text } = message;
  const projectCandidates = [...new Set(message.projectCandidates)].sort();
  const attachmentDigests = [...new Set(message.attachmentDigests)].sort();
  const receiptDigest = hashed(JSON.stringify({ ...message, projectCandidates, attachmentDigests }));
  const previous = db.prepare('SELECT receipt_digest FROM owner_messages WHERE owner_id=? AND message_id=?').get(ownerId, messageId);
  if (previous) return previous.receipt_digest === receiptDigest
    ? { status: 'duplicate' as const, message: ownerMessageReceipt(db, ownerId, messageId, now) }
    : { status: 'conflict' as const, reason: 'owner_message_identity_conflict' };
  if (clarifiesMessageId && !db.prepare(`SELECT 1 FROM owner_messages WHERE owner_id=? AND thread_id=? AND message_id=?
    AND decision_id IS NULL AND superseded_by IS NULL`).get(ownerId, threadId, clarifiesMessageId)) {
    return { status: 'conflict' as const, reason: 'owner_message_clarification_unavailable' };
  }
  const projectId = projectCandidates[0];
  const project = projectCandidates.length === 1
    ? db.prepare('SELECT version FROM projects WHERE owner_id=? AND id=?').get(ownerId, projectId) : undefined;
  const reason = projectCandidates.length !== 1 ? 'select_one_project'
    : !project ? 'project_unavailable' : !intent ? 'action_unspecified' : null;
  let command: OwnerCommand | undefined;
  if (!reason && intent && project) {
    const { type, ...payload } = intent;
    command = ownerCommandSchema.parse({ type, payload, version: 1, expectedVersion: project.version, projectId,
      commandId: `message-${hashed(JSON.stringify([ownerId, messageId]))}` });
  }
  const proposal = command ? JSON.stringify(command) : null;
  const expiresAt = command ? timeAfter(now, 900_000) : null;
  const proposalDigest = proposal ? hashed(JSON.stringify([ownerId, threadId, messageId, receiptDigest, expiresAt, proposal])) : null;
  db.prepare(`INSERT INTO owner_messages(owner_id,message_id,thread_id,receipt_digest,text_digest,project_candidates,attachment_digests,
    created_at,clarification_reason,proposal,proposal_digest,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(ownerId, messageId, threadId, receiptDigest, hashed(text), JSON.stringify(projectCandidates), JSON.stringify(attachmentDigests),
      now, reason, proposal, proposalDigest, expiresAt);
  if (clarifiesMessageId && command) db.prepare('UPDATE owner_messages SET superseded_by=? WHERE owner_id=? AND message_id=?')
    .run(messageId, ownerId, clarifiesMessageId);
  return { status: 'recorded' as const, message: ownerMessageReceipt(db, ownerId, messageId, now) };
}

export function ownerMessages(db: DatabaseSync, ownerId: string, after: number, limit: number, pending: boolean, now: number, messageId?: string, recent = false, ids?: string[]) {
  const rows = db.prepare(`SELECT m.sequence,m.message_id AS messageId,m.thread_id AS threadId,m.text_digest AS textDigest,
      m.project_candidates AS projectCandidates,m.attachment_digests AS attachmentDigests,m.created_at AS createdAt,
      m.clarification_reason AS clarificationReason,m.proposal,m.proposal_digest AS proposalDigest,m.expires_at AS expiresAt,
      m.superseded_by AS supersededBy,m.decision_id AS decisionId,d.verdict,d.reason,
      CASE WHEN m.superseded_by IS NOT NULL THEN 'superseded' WHEN m.decision_id IS NOT NULL THEN 'confirmed'
        WHEN m.expires_at<=? THEN 'expired' WHEN m.proposal IS NOT NULL THEN 'awaiting_confirmation' ELSE 'needs_clarification' END AS state
    FROM owner_messages m LEFT JOIN decisions d ON d.id=m.decision_id AND d.actor_id=m.owner_id
    WHERE m.owner_id=? AND m.sequence>? AND (? IS NULL OR m.message_id=?)
      AND (?=0 OR (m.superseded_by IS NULL AND m.decision_id IS NULL AND (m.expires_at IS NULL OR m.expires_at>?)))
      AND (${ids ? 'm.message_id IN (SELECT value FROM json_each(?))' : '1=1'})
    ORDER BY m.sequence ${recent ? 'DESC' : 'ASC'} LIMIT ?`).all(now, ownerId, after, messageId ?? null, messageId ?? null,
      Number(pending), now, ...(ids ? [JSON.stringify(ids)] : []), limit) as unknown as MessageRow[];
  return (recent ? rows.reverse() : rows).map(row => ({ ...row, projectCandidates: JSON.parse(row.projectCandidates) as string[],
    attachmentDigests: JSON.parse(row.attachmentDigests) as string[], proposal: row.proposal === null ? null : JSON.parse(row.proposal) as OwnerCommand }));
}

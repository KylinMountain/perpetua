import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { OwnerCommand, ProjectScope } from './domain.js';

type Receipt = Extract<OwnerCommand, { type: 'RecordCustomerFeedback' }>['payload'];
type Review = Extract<OwnerCommand, { type: 'ReviewCustomerFeedback' }>['payload'];
type Decision = { state: 'recorded'; feedbackId: string } | { state: 'duplicate'; feedbackId: string } | { state: 'denied'; reason: string };

function redactFeedback(text: string): string {
  return text.replace(/https?:\/\/[^\s<>"']+/giu, '[link removed]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,63}\b/giu, '[email removed]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, '[credential removed]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/gu, '[credential removed]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/gu, '[address removed]')
    .replace(/(?<![A-Za-z0-9])\+?\d(?:[ .()-]*\d){6,}(?![A-Za-z0-9])/gu, '[number removed]');
}

export function recordCustomerFeedback(db: DatabaseSync, scope: ProjectScope, data: Receipt, now: number): Decision {
  const { feedbackId, ...source } = data;
  if (data.observedAt > now) return { state: 'denied', reason: 'feedback_observation_in_future' };
  const summary = redactFeedback(data.summary);
  const digest = createHash('sha256').update(JSON.stringify({ ...source, summary })).digest('hex');
  const existing = db.prepare(`SELECT project_id,id,receipt_digest FROM customer_feedback
    WHERE owner_id=? AND source_id=? AND external_ref_digest=?`).get(scope.ownerId, data.sourceId, data.externalRefDigest);
  if (existing) return existing.project_id === scope.projectId && existing.receipt_digest === digest
    ? { state: 'duplicate', feedbackId: String(existing.id) } : { state: 'denied', reason: 'feedback_receipt_conflict' };
  const added = db.prepare(`INSERT INTO customer_feedback
    (owner_id,project_id,id,source_id,external_ref_digest,evidence_digest,receipt_digest,topic,summary,observed_at,captured_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(owner_id,project_id,id) DO NOTHING`).run(scope.ownerId, scope.projectId, feedbackId,
    data.sourceId, data.externalRefDigest, data.evidenceDigest, digest, data.topic, summary, data.observedAt, now);
  return added.changes ? { state: 'recorded', feedbackId } : { state: 'denied', reason: 'feedback_identity_in_use' };
}

export function reviewCustomerFeedback(db: DatabaseSync, scope: ProjectScope, data: Review, now: number): Decision {
  const { ownerId, projectId } = scope;
  const feedback = db.prepare('SELECT topic FROM customer_feedback WHERE owner_id=? AND project_id=? AND id=?')
    .get(ownerId, projectId, data.feedbackId);
  if (!feedback) return { state: 'denied', reason: 'feedback_not_found' };
  const reason = redactFeedback(data.reason);
  const previous = db.prepare(`SELECT revision,disposition,reason FROM customer_feedback_reviews
    WHERE owner_id=? AND project_id=? AND feedback_id=? ORDER BY revision DESC LIMIT 1`).get(ownerId, projectId, data.feedbackId);
  if (previous?.revision === data.revision && previous.disposition === data.disposition && previous.reason === reason) {
    return { state: 'duplicate', feedbackId: data.feedbackId };
  }
  if (previous && previous.disposition !== 'parked') return { state: 'denied', reason: 'feedback_review_is_terminal' };
  if (data.revision !== Number(previous?.revision ?? 0) + 1) return { state: 'denied', reason: 'feedback_review_version_conflict' };
  if (data.disposition === 'candidate' && !['bug', 'feature_request'].includes(String(feedback.topic))) {
    return { state: 'denied', reason: 'feedback_topic_requires_support_review' };
  }
  db.prepare('INSERT INTO customer_feedback_reviews VALUES (?,?,?,?,?,?,?)')
    .run(ownerId, projectId, data.feedbackId, data.revision, data.disposition, reason, now);
  return { state: 'recorded', feedbackId: data.feedbackId };
}

const feedbackFields = `f.sequence,f.id,f.project_id AS projectId,f.source_id AS sourceId,f.external_ref_digest AS externalRefDigest,
  f.evidence_digest AS evidenceDigest,f.topic,f.summary,f.observed_at AS observedAt,f.captured_at AS capturedAt,
  coalesce(r.revision,0) AS revision,r.reason AS reviewReason,r.reviewed_at AS reviewedAt,
  coalesce(r.disposition,CASE WHEN f.topic IN ('complaint','refund','external_commitment') THEN 'owner_review' ELSE 'captured' END) AS state`;
const latestReview = `LEFT JOIN customer_feedback_reviews r ON r.owner_id=f.owner_id AND r.project_id=f.project_id AND r.feedback_id=f.id
  AND r.revision=(SELECT max(revision) FROM customer_feedback_reviews WHERE owner_id=f.owner_id AND project_id=f.project_id AND feedback_id=f.id)`;

export function feedbackReceipts(db: DatabaseSync, ownerId: string, after: number, limit: number) {
  return db.prepare(`SELECT ${feedbackFields} FROM customer_feedback f ${latestReview}
    WHERE f.owner_id=? AND f.sequence>? ORDER BY f.sequence LIMIT ?`).all(ownerId, after, limit);
}

export function pendingSupportReviews(db: DatabaseSync, ownerId: string, projectId: string | null = null) {
  return db.prepare(`SELECT ${feedbackFields} FROM customer_feedback f ${latestReview}
    WHERE f.owner_id=? AND (? IS NULL OR f.project_id=?) AND r.revision IS NULL AND f.topic IN ('complaint','refund','external_commitment')
    ORDER BY f.sequence LIMIT 100`).all(ownerId, projectId, projectId);
}

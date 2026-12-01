import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { OwnerCommand, ProjectScope } from './domain.js';

type Receipt = Extract<OwnerCommand, { type: 'RecordFinanceReceipt' }>['payload'];
type Result = { state: 'recorded'; sequence: number } | { state: 'duplicate' } | { state: 'denied'; reason: string };

export function recordFinanceReceipt(db: DatabaseSync, { ownerId, projectId }: ProjectScope, input: Receipt, now: number): Result {
  const { sourceId, receiptId, revision, currency, kind, occurredAt, evidenceDigest, reading } = input;
  if (occurredAt > now) return { state: 'denied', reason: 'finance_receipt_in_future' };
  const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const current = db.prepare(`SELECT project_id,revision,currency,kind,occurred_at FROM finance_receipts
    WHERE owner_id=? AND source_id=? AND receipt_id=? ORDER BY revision DESC LIMIT 1`).get(ownerId, sourceId, receiptId);
  if (current && (current.project_id !== projectId || current.currency !== currency || current.kind !== kind
    || current.occurred_at !== occurredAt)) return { state: 'denied', reason: 'finance_receipt_scope_conflict' };
  if (current && revision <= Number(current.revision)) {
    const existing = db.prepare(`SELECT request_digest FROM finance_receipts
      WHERE owner_id=? AND source_id=? AND receipt_id=? AND revision=?`).get(ownerId, sourceId, receiptId, revision);
    return existing?.request_digest === digest ? { state: 'duplicate' } : { state: 'denied', reason: 'finance_receipt_revision_conflict' };
  }
  if (revision !== Number(current?.revision ?? 0) + 1) return { state: 'denied', reason: 'finance_receipt_revision_gap' };
  const added = db.prepare(`INSERT INTO finance_receipts
    (owner_id,project_id,source_id,receipt_id,revision,currency,kind,amount_minor,occurred_at,recorded_at,evidence_digest,request_digest)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(ownerId, projectId, sourceId, receiptId, revision, currency, kind,
    reading.quality === 'known' ? reading.amountMinor : null, occurredAt, now, evidenceDigest, digest);
  return { state: 'recorded', sequence: Number(added.lastInsertRowid) };
}

export function financeReceipts(db: DatabaseSync, ownerId: string, after: number, limit: number) {
  return db.prepare(`SELECT sequence,project_id AS projectId,source_id AS sourceId,receipt_id AS receiptId,revision,currency,kind,
      amount_minor AS amountMinor,CASE WHEN amount_minor IS NULL THEN 'unknown' ELSE 'known' END AS quality,
      occurred_at AS occurredAt,recorded_at AS recordedAt,evidence_digest AS evidenceDigest
    FROM finance_receipts WHERE owner_id=? AND sequence>? ORDER BY sequence LIMIT ?`).all(ownerId, after, limit);
}

export function projectFinance(db: DatabaseSync, { ownerId, projectId }: ProjectScope) {
  const statement = db.prepare(`SELECT r.currency,r.kind,r.amount_minor FROM finance_receipts r WHERE r.owner_id=? AND r.project_id=?
    AND NOT EXISTS (SELECT 1 FROM finance_receipts newer WHERE newer.owner_id=r.owner_id AND newer.source_id=r.source_id
      AND newer.receipt_id=r.receipt_id AND newer.revision>r.revision) ORDER BY r.currency`);
  statement.setReadBigInts(true);
  const current = statement.all(ownerId, projectId);
  const totals = new Map<string, { income: bigint; direct_cost: bigint; income_refund: bigint; cost_refund: bigint; unknownReceipts: number }>();
  for (const row of current) {
    const currency = String(row.currency);
    const balance = totals.get(currency) ?? { income: 0n, direct_cost: 0n, income_refund: 0n, cost_refund: 0n, unknownReceipts: 0 };
    if (row.amount_minor === null) balance.unknownReceipts++;
    else balance[row.kind as Receipt['kind']] += row.amount_minor as bigint;
    totals.set(currency, balance);
  }
  return [...totals].map(([currency, balance]) => ({ currency, incomeMinor: String(balance.income), directCostMinor: String(balance.direct_cost),
    incomeRefundMinor: String(balance.income_refund), costRefundMinor: String(balance.cost_refund), unknownReceipts: balance.unknownReceipts,
    knownNetMinor: String(balance.income - balance.income_refund - balance.direct_cost + balance.cost_refund) }));
}

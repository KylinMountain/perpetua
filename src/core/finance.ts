import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { OwnerCommand, ProjectScope } from './domain.js';

type Receipt = Extract<OwnerCommand, { type: 'RecordFinanceReceipt' }>['payload'];
type SharedReceipt = Extract<OwnerCommand, { type: 'RecordSharedFinanceReceipt' }>['payload'] & { kind: 'direct_cost' };
type Result = { state: 'recorded'; sequence: number; projectIds: string[] } | { state: 'duplicate' } | { state: 'denied'; reason: string };

export function recordFinanceReceipt(db: DatabaseSync, { ownerId, projectId }: ProjectScope, input: Receipt | SharedReceipt, now: number): Result {
  const { sourceId, receiptId, revision, currency, kind, occurredAt, evidenceDigest, reading } = input;
  if (occurredAt > now) return { state: 'denied', reason: 'finance_receipt_in_future' };
  const mode = 'allocations' in input ? 'shared' : 'direct';
  const allocations = 'allocations' in input ? [...input.allocations].sort((a, b) => a.projectId.localeCompare(b.projectId, 'en')) : [];
  const digest = createHash('sha256').update(JSON.stringify('allocations' in input ? { ...input, allocations } : input)).digest('hex');
  const current = db.prepare(`SELECT sequence,project_id,revision,currency,kind,occurred_at,allocation_mode FROM finance_receipts
    WHERE owner_id=? AND source_id=? AND receipt_id=? ORDER BY revision DESC LIMIT 1`).get(ownerId, sourceId, receiptId);
  if (current && (current.project_id !== projectId || current.currency !== currency || current.kind !== kind
    || current.occurred_at !== occurredAt || current.allocation_mode !== mode)) return { state: 'denied', reason: 'finance_receipt_scope_conflict' };
  if (current && revision <= Number(current.revision)) {
    const existing = db.prepare(`SELECT request_digest FROM finance_receipts
      WHERE owner_id=? AND source_id=? AND receipt_id=? AND revision=?`).get(ownerId, sourceId, receiptId, revision);
    return existing?.request_digest === digest ? { state: 'duplicate' } : { state: 'denied', reason: 'finance_receipt_revision_conflict' };
  }
  if (revision !== Number(current?.revision ?? 0) + 1) return { state: 'denied', reason: 'finance_receipt_revision_gap' };
  const allocationProjects = new Set(allocations.map(item => item.projectId));
  if (allocationProjects.size !== allocations.length) return { state: 'denied', reason: 'finance_allocation_project_repeated' };
  const project = db.prepare("SELECT 1 FROM projects WHERE owner_id=? AND id=? AND state IN ('active','paused')");
  if (allocations.some(item => !project.get(ownerId, item.projectId))) return { state: 'denied', reason: 'finance_allocation_project_unavailable' };
  const allocated = allocations.reduce((sum, item) => sum + BigInt(item.amountMinor), 0n);
  if (allocated > BigInt(reading.quality === 'known' ? reading.amountMinor : 0)) {
    return { state: 'denied', reason: 'finance_allocation_exceeds_known_amount' };
  }
  const added = db.prepare(`INSERT INTO finance_receipts
    (owner_id,project_id,source_id,receipt_id,revision,currency,kind,amount_minor,occurred_at,recorded_at,evidence_digest,request_digest,
      allocation_mode,allocation_count) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(ownerId, projectId, sourceId, receiptId, revision, currency, kind,
    reading.quality === 'known' ? reading.amountMinor : null, occurredAt, now, evidenceDigest, digest, mode, allocations.length);
  const sequence = Number(added.lastInsertRowid);
  const insert = db.prepare('INSERT INTO finance_allocations VALUES (?,?,?,?)');
  for (const item of allocations) insert.run(sequence, ownerId, item.projectId, item.amountMinor);
  const affected = new Set([projectId, ...allocationProjects]);
  if (current && mode === 'shared') {
    for (const row of db.prepare('SELECT project_id FROM finance_allocations WHERE finance_sequence=?').all(current.sequence)) {
      affected.add(String(row.project_id));
    }
  }
  return { state: 'recorded', sequence, projectIds: [...affected] };
}

export function financeReceipts(db: DatabaseSync, ownerId: string, after: number, limit: number) {
  const receipts = db.prepare(`SELECT sequence,project_id AS projectId,source_id AS sourceId,receipt_id AS receiptId,revision,currency,kind,
      allocation_mode AS allocationMode,
      amount_minor AS amountMinor,CASE WHEN amount_minor IS NULL THEN 'unknown' ELSE 'known' END AS quality,
      occurred_at AS occurredAt,recorded_at AS recordedAt,evidence_digest AS evidenceDigest
    FROM finance_receipts WHERE owner_id=? AND sequence>? ORDER BY sequence LIMIT ?`).all(ownerId, after, limit);
  const shares = db.prepare(`SELECT project_id AS projectId,amount_minor AS amountMinor FROM finance_allocations
    WHERE finance_sequence=? AND owner_id=? ORDER BY project_id`);
  return receipts.map(row => row.allocationMode === 'shared' ? { ...row, allocations: shares.all(row.sequence, ownerId) } : row);
}

export function projectFinance(db: DatabaseSync, { ownerId, projectId }: ProjectScope) {
  const statement = db.prepare(`SELECT r.currency,r.kind,r.amount_minor FROM current_finance_receipts r
    WHERE r.owner_id=? AND r.project_id=? AND r.allocation_mode='direct'
    UNION ALL SELECT r.currency,'allocated_cost',a.amount_minor FROM finance_allocations a
      JOIN current_finance_receipts r ON r.sequence=a.finance_sequence
    WHERE a.owner_id=? AND a.project_id=? ORDER BY currency`);
  statement.setReadBigInts(true);
  const current = statement.all(ownerId, projectId, ownerId, projectId);
  type Kind = Receipt['kind'] | 'allocated_cost';
  const totals = new Map<string, Record<Kind, bigint> & { unknownReceipts: number }>();
  for (const row of current) {
    const currency = String(row.currency);
    const balance = totals.get(currency) ?? { income: 0n, direct_cost: 0n, allocated_cost: 0n, income_refund: 0n, cost_refund: 0n, unknownReceipts: 0 };
    if (row.amount_minor === null) balance.unknownReceipts++;
    else balance[row.kind as Kind] += row.amount_minor as bigint;
    totals.set(currency, balance);
  }
  return [...totals].map(([currency, balance]) => ({ currency, incomeMinor: String(balance.income), directCostMinor: String(balance.direct_cost),
    allocatedCostMinor: String(balance.allocated_cost),
    incomeRefundMinor: String(balance.income_refund), costRefundMinor: String(balance.cost_refund), unknownReceipts: balance.unknownReceipts,
    knownNetMinor: String(balance.income - balance.income_refund - balance.direct_cost - balance.allocated_cost + balance.cost_refund) }));
}

export function sharedFinance(db: DatabaseSync, ownerId: string) {
  const statement = db.prepare(`SELECT r.currency,r.amount_minor,
      (SELECT coalesce(sum(a.amount_minor),0) FROM finance_allocations a WHERE a.finance_sequence=r.sequence) AS allocated
    FROM current_finance_receipts r WHERE r.owner_id=? AND r.allocation_mode='shared' ORDER BY r.currency`);
  statement.setReadBigInts(true);
  const totals = new Map<string, { total: bigint; allocated: bigint; unknown: number }>();
  for (const row of statement.all(ownerId)) {
    const currency = String(row.currency);
    const balance = totals.get(currency) ?? { total: 0n, allocated: 0n, unknown: 0 };
    if (row.amount_minor === null) balance.unknown++;
    else balance.total += row.amount_minor as bigint;
    balance.allocated += row.allocated as bigint;
    totals.set(currency, balance);
  }
  return [...totals].map(([currency, balance]) => ({ currency, knownCostMinor: String(balance.total),
    allocatedMinor: String(balance.allocated), unallocatedMinor: String(balance.total - balance.allocated), unknownReceipts: balance.unknown }));
}

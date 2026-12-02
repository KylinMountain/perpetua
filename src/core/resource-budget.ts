import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export function budgetExposure(db: DatabaseSync, ownerId: string, projectId?: string) {
  const row = db.prepare(`SELECT
      total(CASE WHEN state='settled' THEN used ELSE 0 END) AS settledUnits,
      total(CASE WHEN state='held' THEN amount ELSE 0 END) AS heldUnits,
      total(CASE WHEN state='pending_reconciliation' THEN amount ELSE 0 END) AS unknownUnits
    FROM reservations WHERE owner_id=?${projectId === undefined ? '' : ' AND project_id=?'}`)
    .get(...(projectId === undefined ? [ownerId] : [ownerId, projectId]));
  const calls = db.prepare(`SELECT count(*) FILTER (WHERE state='settled') AS settled,
    count(*) FILTER (WHERE state='held') AS held, count(*) FILTER (WHERE state='unknown') AS unknown
    FROM department_calls WHERE owner_id=?${projectId === undefined ? '' : ' AND project_id=?'}`)
    .get(...(projectId === undefined ? [ownerId] : [ownerId, projectId]))!;
  const settledUnits = Number(row?.settledUnits) + Number(calls.settled);
  const heldUnits = Number(row?.heldUnits) + Number(calls.held);
  const unknownUnits = Number(row?.unknownUnits) + Number(calls.unknown);
  return { settledUnits, heldUnits, unknownUnits, committedUnits: settledUnits + heldUnits + unknownUnits };
}

// Existing governance units count admitted work. Provider token counters are separate receipts.
export type RecordUsage = (stdout: string) => void;
export type CheckQuota = (kind: string) => Promise<void>;

export function usageReceipt(kind: string, stdout: string) {
  const lines = kind === 'claude' ? [stdout] : stdout.trim().split('\n');
  const receipts: Record<string, number>[] = [];
  for (const line of lines) {
    try {
      const event = JSON.parse(line);
      const usage = kind === 'claude' || event.type === 'turn.completed' || event.type === 'final' ? event.usage : null;
      if (!usage) continue;
      const counters = Object.fromEntries(Object.entries(usage).filter(([key, value]) =>
        /^(input_tokens|output_tokens|cached_input_tokens|cache_creation_input_tokens|cache_read_input_tokens|total_tokens)$/.test(key)
        && typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) as Record<string, number>;
      if (Object.keys(counters).length) receipts.push(counters);
    } catch { /* Non-event CLI output has no usage receipt. */ }
  }
  return receipts.length ? JSON.stringify(receipts) : null;
}

export async function departmentCall<T>(db: DatabaseSync, ownerId: string, projectId: string | null, role: string,
  agent: string, check: CheckQuota | undefined, run: (record: RecordUsage) => Promise<T>) {
  const checkBudget = () => {
    const portfolio = db.prepare('SELECT limit_units FROM portfolio_budget_accounts WHERE owner_id=?').get(ownerId);
    if ((!projectId && !portfolio) || (portfolio && budgetExposure(db, ownerId).committedUnits >= Number(portfolio.limit_units)))
      throw new Error('组合调用预算未设置或已用尽');
    if (projectId) {
      const budget = db.prepare(`SELECT b.limit_units FROM budget_accounts b JOIN projects p ON p.owner_id=b.owner_id AND p.id=b.project_id
        LEFT JOIN project_department d ON d.owner_id=p.owner_id AND d.project_id=p.id
        WHERE b.owner_id=? AND b.project_id=? AND p.state!='paused' AND d.stopped_at IS NULL`).get(ownerId, projectId);
      if (!budget || budgetExposure(db, ownerId, projectId).committedUnits >= Number(budget.limit_units))
        throw new Error('项目已暂停、缺少预算或调用预算已用尽');
    }
  };
  if (check) {
    checkBudget();
    await check(agent);
  }
  const id = randomUUID();
  db.exec('BEGIN IMMEDIATE');
  try {
    checkBudget();
    db.prepare("INSERT INTO department_calls VALUES (?,?,?,?,?,'held',?,NULL,NULL)").run(id, ownerId, projectId, role, agent, Date.now());
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  let usage: string | null = null;
  let state = 'unknown';
  try {
    const result = await run(stdout => { usage = usageReceipt(agent, stdout); });
    if (result !== undefined) state = 'settled';
    return result;
  } finally {
    db.prepare('UPDATE department_calls SET state=?,usage=?,finished_at=? WHERE id=?').run(state, usage, Date.now(), id);
  }
}

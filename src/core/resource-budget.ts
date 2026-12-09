import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { formatter, localTime } from './owner-attention.js';
import { secretarySchedule } from './secretary.js';
import { callDepartments, type CallDepartment } from './agent-definitions.js';
export { callDepartments, type CallDepartment } from './agent-definitions.js';

export function budgetExposure(db: DatabaseSync, ownerId: string, projectId?: string) {
  const row = db.prepare(`SELECT
      total(CASE WHEN state='settled' THEN used ELSE 0 END) AS settledUnits,
      total(CASE WHEN state='held' THEN amount ELSE 0 END) AS heldUnits,
      total(CASE WHEN state='pending_reconciliation' THEN amount ELSE 0 END) AS unknownUnits
    FROM reservations WHERE owner_id=?${projectId === undefined ? '' : ' AND project_id=?'}`)
    .get(...(projectId === undefined ? [ownerId] : [ownerId, projectId]));
  const settledUnits = Number(row?.settledUnits);
  const heldUnits = Number(row?.heldUnits);
  const unknownUnits = Number(row?.unknownUnits);
  return { settledUnits, heldUnits, unknownUnits, committedUnits: settledUnits + heldUnits + unknownUnits };
}

// Agent calls made by the secretary and the departments are counted apart from the governed task budget above.
// Each department may have a daily call limit in the Owner's time zone; with no limit set, calls are not capped.
// Every started call counts for its day, including failed ones, and the count starts over the next day.
// Provider token counters are kept as receipts only.
export type RecordUsage = ((stdout: string) => void) & { readonly callId?:string };
export type CheckQuota = (kind: string, signal?: AbortSignal) => Promise<void>;

// Only admission failures raised before a model invocation are safe to retry automatically.
// Once run() starts, its errors must not acquire this classification: its external result may be unknown.
export class DepartmentUnavailable extends Error {
  constructor(readonly reason: string, readonly retryAt: number, message = '执行资源暂不可用，等待恢复后继续') {
    super(message);
    this.name = 'DepartmentUnavailable';
    if (!Number.isSafeInteger(retryAt) || retryAt < 0) throw new Error('Invalid department retry time');
  }
}

export function isDepartmentUnavailable(error: unknown): error is DepartmentUnavailable {
  return error instanceof DepartmentUnavailable;
}

type ReleaseQuota = () => void;
const noopRelease: ReleaseQuota = () => {};
// One active background Codex call per owner in this daemon, across all projects and departments.
const codexSlots = new Map<string, Array<() => void>>();

function acquireCodexSlot(ownerId: string, signal?: AbortSignal): Promise<ReleaseQuota> {
  signal?.throwIfAborted();
  let queue = codexSlots.get(ownerId);
  if (!queue) {
    queue = [];
    codexSlots.set(ownerId, queue);
    return Promise.resolve(releaser(ownerId, queue));
  }
  const pending = queue;
  return new Promise((resolve, reject) => {
    const next = () => {
      signal?.removeEventListener('abort', cancelled);
      resolve(releaser(ownerId, pending));
    };
    const cancelled = () => {
      const position = pending.indexOf(next);
      if (position >= 0) pending.splice(position, 1);
      reject(signal?.reason);
    };
    pending.push(next);
    signal?.addEventListener('abort', cancelled, { once: true });
  });
}

function releaser(ownerId: string, queue: Array<() => void>): ReleaseQuota {
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const next = queue.shift();
    if (next) next();
    else codexSlots.delete(ownerId);
  };
}

// Some workflows must refresh memory after provider admission and before writing their session intent.
// They acquire here and pass no check to departmentCall; otherwise departmentCall owns the slot itself.
export async function acquireDepartmentQuota(ownerId: string, kind: string, check?: CheckQuota, signal?: AbortSignal): Promise<ReleaseQuota> {
  const release = kind === 'codex' && check ? await acquireCodexSlot(ownerId, signal) : noopRelease;
  try {
    signal?.throwIfAborted();
    await check?.(kind, signal);
    signal?.throwIfAborted();
    return release;
  } catch (error) { release(); throw error; }
}

const callDepartment = (role: string) => role.split('.')[0] as CallDepartment;
const today = (db: DatabaseSync, ownerId: string, now: number) =>
  localTime(formatter(secretarySchedule(db, ownerId).timeZone), now).day;

// Find the next local calendar boundary rather than assuming every local day is 24 hours.
export function nextDepartmentDay(db: DatabaseSync, ownerId: string, now: number) {
  const format = formatter(secretarySchedule(db, ownerId).timeZone);
  const day = localTime(format, now).day;
  let low = Math.floor(now), high = low + 48 * 60 * 60_000;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (localTime(format, middle).day === day) low = middle;
    else high = middle;
  }
  return high;
}

export function callLimits(db: DatabaseSync, ownerId: string, now = Date.now()) {
  const day = today(db, ownerId, now);
  return callDepartments.map(department => {
    const limit = db.prepare('SELECT daily_limit FROM department_call_limits WHERE owner_id=? AND department=?').get(ownerId, department);
    const used = db.prepare("SELECT count(*) AS n FROM department_calls WHERE owner_id=? AND day=? AND (role=? OR role LIKE ? || '.%')")
      .get(ownerId, day, department, department);
    return { department, dailyLimit: limit ? Number(limit.daily_limit) : null, usedToday: Number(used?.n ?? 0) };
  });
}

export function setCallLimit(db: DatabaseSync, ownerId: string, department: CallDepartment, dailyLimit: number | null) {
  if (dailyLimit === null) db.prepare('DELETE FROM department_call_limits WHERE owner_id=? AND department=?').run(ownerId, department);
  else db.prepare(`INSERT INTO department_call_limits VALUES (?,?,?)
    ON CONFLICT(owner_id,department) DO UPDATE SET daily_limit=excluded.daily_limit`).run(ownerId, department, dailyLimit);
}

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
  agent: string, check: CheckQuota | undefined, run: (record: RecordUsage) => Promise<T>, now: () => number = Date.now, signal?: AbortSignal,
  commitLaunch?: (callId: string) => void, prepareLaunch?: () => Promise<void>) {
  const department = callDepartment(role);
  if (!(callDepartments as readonly string[]).includes(department)) throw new Error('Unknown call department');
  const checkLimit = () => {
    if (projectId && !db.prepare(`SELECT 1 FROM projects p LEFT JOIN project_department d ON d.owner_id=p.owner_id AND d.project_id=p.id
      WHERE p.owner_id=? AND p.id=? AND p.state!='paused' AND d.stopped_at IS NULL`).get(ownerId, projectId))
      throw new Error('项目已暂停或已停止');
    const limit = callLimits(db, ownerId, now()).find(item => item.department === department);
    if (limit?.dailyLimit != null && limit.usedToday >= limit.dailyLimit) {
      throw new DepartmentUnavailable('daily_call_limit', nextDepartmentDay(db, ownerId, now()),
        `今天的调用次数已到上限（${limit.dailyLimit} 次），恢复后继续`);
    }
  };
  checkLimit();
  const release = await acquireDepartmentQuota(ownerId, agent, check, signal);
  try {
    // Snapshot inputs only after the asynchronous provider admission; do filesystem preparation outside SQLite.
    if (prepareLaunch) await prepareLaunch();
    signal?.throwIfAborted();
    const id = randomUUID();
    db.exec('BEGIN IMMEDIATE');
    try {
      checkLimit();
      db.prepare("INSERT INTO department_calls VALUES (?,?,?,?,?,'held',?,NULL,NULL,?)")
        .run(id, ownerId, projectId, role, agent, now(), today(db, ownerId, now()));
      // Optional trusted domain check/write occurs before the reservation commits.
      // Never call a provider or touch the filesystem here.
      commitLaunch?.(id);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    let usage: string | null = null;
    let state = 'unknown';
    try {
      const record:RecordUsage = Object.assign((stdout:string) => { usage = usageReceipt(agent, stdout); }, {callId:id});
      const result = await run(record);
      if (result !== undefined) state = 'settled';
      return result;
    } catch (error) {
      // A downstream runner cannot turn a started invocation into a retryable admission failure.
      if (isDepartmentUnavailable(error)) throw new Error(error.message, { cause: error });
      throw error;
    } finally {
      db.prepare('UPDATE department_calls SET state=?,usage=?,finished_at=? WHERE id=?').run(state, usage, now(), id);
    }
  } finally { release(); }
}

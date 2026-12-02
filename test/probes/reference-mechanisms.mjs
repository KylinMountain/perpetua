import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

// Point this at the unpacked, independently pinned snapshots referenced in docs/02.
assert.ok(process.env.PERPETUA_REFERENCE_ROOT, 'Set PERPETUA_REFERENCE_ROOT to the pinned source snapshots');
const root = resolve(process.env.PERPETUA_REFERENCE_ROOT);
const realModule = path => import(pathToFileURL(join(root, path)).href);

test('DSH Effects retains a newer queued generation after the old handler completes', async t => {
  const { Effects } = await realModule('DSH/src/app/effects.ts');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE effect(kind TEXT, key TEXT, value TEXT, seq INTEGER, due INTEGER, since TEXT,
    generation INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0, error TEXT DEFAULT '', PRIMARY KEY(kind,key))`);
  let room = 1;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const processed = [];
  const effects = new Effects({ db, afterCommit: fn => fn() }, { claim: () => ({ set() {} }) }, () => 500);
  effects.handle('relay', async event => {
    processed.push(event.text);
    if (event.text === 'old') {
      entered.resolve();
      await release.promise;
    }
  }, { limit: () => room });
  effects.enqueue('relay', 'key', { text: 'old' });
  effects.start();
  await entered.promise;
  room = 0;
  effects.enqueue('relay', 'key', { text: 'new' });
  release.resolve();
  await effects.idle();
  assert.equal(db.prepare('SELECT generation FROM effect').get().generation, 1);
  room = 1;
  await effects.idle();
  assert.deepEqual(processed, ['old', 'new']);
  assert.equal(effects.pending('relay'), false);
  await effects.drain();
});

test('Paperclip queue ordering filters readiness and ages a waiting person task', async t => {
  const original = readFileSync(join(root, 'Paperclip/server/src/services/queued-comment-delivery.ts'), 'utf8');
  const constant = /^export const EXTERNAL_CHAT_MESSAGE_WAKE_REASON = [^;]*;/m.exec(original)?.[0];
  assert.ok(constant);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '../queued-comment-delivery.js' && context.parentURL?.endsWith('/queued-run-dispatch-order.ts')) {
        return { url: 'data:text/javascript,' + encodeURIComponent(constant), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { QUEUED_RUN_AGING_MS, oldestShareCandidate, queuedRunDispatchClass } =
    await realModule('Paperclip/server/src/services/heartbeat/queued-run-dispatch-order.ts');
  const now = new Date(QUEUED_RUN_AGING_MS * 2);
  const waiting = { id: 'waiting', createdAt: new Date(0), wakeReason: null, requestedByUser: false,
    sourceEndedAt: null, readinessRank: 0, priorityRank: 10, personTask: true };
  assert.equal(queuedRunDispatchClass(waiting, now), 'person');
  assert.equal(oldestShareCandidate([{ ...waiting, id: 'not-ready', readinessRank: 3 }, waiting], now)?.id, 'waiting');
  assert.equal(oldestShareCandidate([{ ...waiting, createdAt: new Date(now.getTime() - 1_000) }], now), null);
});

test('Orca recovery selects settled dispatches, re-reads under the writer lock, and leaves active ones alone', async t => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'perpetua-orca-source-')));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'worker-dispatch-settlement.ts');
  const snapshot = 'orca-88fe7610f3add0ed253cbc30a3c80f03c50fb19e';
  const bytes = execFileSync('tar', ['-xOf', join(root, 'Orca.tgz'),
    snapshot + '/src/main/runtime/orchestration/db/worker-dispatch/worker-dispatch-settlement.ts']);
  writeFileSync(file, bytes);
  const transitionPort = `
    export function beginLifecycleWriteTransaction(db) { db.exec('BEGIN IMMEDIATE'); }
    export function commitLifecycleWriteTransaction(db) { db.exec('COMMIT'); }
    export function rollbackLifecycleWriteTransaction(db) { db.exec('ROLLBACK'); }
    export function transitionLifecycleWithDb(db, change) {
      if (!db.isTransaction) throw new Error('expected reconciliation write transaction');
      db.prepare('UPDATE worker_dispatches SET state=? WHERE dispatch_id=? AND state=?').run(change.to, change.id, change.from);
    }
  `;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '../lifecycle-transition' && context.parentURL === pathToFileURL(file).href) {
        return { url: 'data:text/javascript,' + encodeURIComponent(transitionPort), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { reconcileSettledWorkerDispatches } = await import(pathToFileURL(file).href);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE worker_dispatches(dispatch_id TEXT PRIMARY KEY, state TEXT);
    CREATE TABLE dispatch_contexts(id TEXT PRIMARY KEY, status TEXT);
    INSERT INTO dispatch_contexts VALUES ('live','dispatched'), ('old','completed');
    INSERT INTO worker_dispatches VALUES ('live','ready'), ('old','start_unknown')`);
  reconcileSettledWorkerDispatches(db);
  reconcileSettledWorkerDispatches(db);
  assert.deepEqual(db.prepare('SELECT state FROM worker_dispatches ORDER BY dispatch_id').all()
    .map(row => row.state), ['ready', 'abandoned']);
});

test('Octop proactive scheduler defers outside allowed hours and while the agent is busy', () => {
  const source = join(root, 'Octop/src/octop/infra/proactive/scheduler.py');
  execFileSync(process.env.PERPETUA_REFERENCE_PYTHON ?? 'python3', ['-c', `
import ast
from pathlib import Path
import sys
path = Path(sys.argv[1])
tree = ast.parse(path.read_text())
names = {"TimingDecision", "decide_send_timing", "is_in_active_hours", "next_window_opening", "idle_ready_at", "_resolve_timezone", "_window_containing_or_next", "_clock_in_window", "_floor_minute", "_parse_hhmm"}
constants = {"_UTC_TZ_NAME", "_IDLE_HOURS", "_BUSY_RETRY", "_PUSH_ACTIVITY_SLACK", "_OPEN_JITTER_MINUTES"}
nodes = [n for n in tree.body if getattr(n, "name", None) in names
    or isinstance(n, ast.Assign) and isinstance(n.targets[0], ast.Name) and n.targets[0].id in constants
    or isinstance(n, ast.ImportFrom) and n.module in {"__future__", "datetime", "zoneinfo"}
    or isinstance(n, ast.Import) and n.names[0].name == "random"]
scope = {}
exec(compile(ast.Module(body=nodes, type_ignores=[]), str(path), "exec"), scope)
datetime, UTC = scope["datetime"], scope["UTC"]
scope["random"].seed(10)
run = scope["decide_send_timing"]
hours = {"active_hours_start": "09:00", "active_hours_end": "17:00"}
outside = run(now=datetime(2024, 1, 1, 8, tzinfo=UTC), **hours)
assert not outside.send and outside.retry_at.hour == 9
inside = datetime(2024, 1, 1, 12, tzinfo=UTC)
busy = run(now=inside, agent_busy=True, **hours)
assert not busy.send and busy.retry_at - inside == scope["timedelta"](minutes=15)
assert run(now=inside, **hours).send
`, source], { stdio: 'pipe', timeout: 5_000 });
});

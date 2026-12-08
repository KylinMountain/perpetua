import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentRoster } from '../dist/core/agents.js';
import { Governance } from '../dist/core/governance.js';
import { acquireDepartmentQuota, callLimits, departmentCall, DepartmentUnavailable, isDepartmentUnavailable, nextDepartmentDay, setCallLimit } from '../dist/core/resource-budget.js';
import { Storage } from '../dist/core/storage.js';

async function fixture(t, timeZone = 'Asia/Shanghai') {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const clock = { value: Date.parse('2026-12-03T15:59:30Z') };
  const now = () => clock.value;
  const governance = new Governance(storage, { now });
  assert.equal(governance.command('owner', { version: 1, commandId: 'create', type: 'CreateProject', projectId: 'project',
    payload: { title: 'Project', workspace: '/fixture/project' } }).verdict, 'allow');
  assert.equal(governance.command('owner', { version: 1, commandId: 'attention', type: 'ConfigureOwnerAttention', projectId: 'project',
    expectedVersion: governance.status('owner')[0].version,
    payload: { timeZone, intervalMs: 60_000, dailyLimit: 3, maxDecisionsPerDigest: 5 } }).verdict, 'allow');
  storage.db.prepare("UPDATE projects SET state='active' WHERE owner_id='owner' AND id='project'").run();
  return { storage, clock, now, governance, calls: () => storage.db.prepare('SELECT * FROM department_calls ORDER BY started_at,rowid').all() };
}

test('department allowance resets at local midnight, including 23-hour and 25-hour DST days', async t => {
  const shanghai = await fixture(t);
  assert.equal(nextDepartmentDay(shanghai.storage.db, 'owner', Date.parse('2026-12-03T15:59:59.999Z')),
    Date.parse('2026-12-03T16:00:00Z'));
  assert.equal(nextDepartmentDay(shanghai.storage.db, 'owner', Date.parse('2026-12-03T16:00:00Z')),
    Date.parse('2026-12-04T16:00:00Z'));
  const newYork = await fixture(t, 'America/New_York');
  for (const [start, end, hours] of [
    ['2026-03-08T05:00:00Z', '2026-03-09T04:00:00Z', 23],
    ['2026-11-01T04:00:00Z', '2026-11-02T05:00:00Z', 25],
  ]) {
    const next = nextDepartmentDay(newYork.storage.db, 'owner', Date.parse(start));
    assert.equal(next, Date.parse(end));
    assert.equal((next - Date.parse(start)) / 3_600_000, hours);
  }
});

test('a daily admission denial invokes neither quota nor model and the next local day permits the original work', async t => {
  const { storage, clock, now, calls } = await fixture(t);
  let quotaChecks = 0;
  let modelCalls = 0;
  const run = async record => { modelCalls++; record('{"type":"turn.completed","usage":{"input_tokens":7}}'); return 'written'; };
  const check = async () => { quotaChecks++; };
  setCallLimit(storage.db, 'owner', 'operations', 1);
  assert.equal(await departmentCall(storage.db, 'owner', 'project', 'operations.writer', 'codex', check, run, now), 'written');
  await assert.rejects(departmentCall(storage.db, 'owner', 'project', 'operations.writer', 'codex', check, run, now),
    error => isDepartmentUnavailable(error) && error.reason === 'daily_call_limit' && error.retryAt === Date.parse('2026-12-03T16:00:00Z'));
  assert.deepEqual([quotaChecks, modelCalls, calls().length], [1, 1, 1]);
  assert.equal(calls()[0].state, 'settled');
  clock.value = Date.parse('2026-12-03T16:00:00Z');
  assert.equal(callLimits(storage.db, 'owner', now()).find(row => row.department === 'operations').usedToday, 0);
  assert.equal(await departmentCall(storage.db, 'owner', 'project', 'operations.writer', 'codex', check, run, now), 'written');
  assert.deepEqual([quotaChecks, modelCalls, calls().length], [2, 2, 2]);
  assert.equal(calls().some(row => row.state === 'held'), false);
});

test('provider quota gates fail before reserving a call and recover using fresh read-only quota evidence', async t => {
  const { storage, clock, now, calls } = await fixture(t);
  let available = false;
  let reads = 0;
  let modelCalls = 0;
  const roster = new AgentRoster(storage.db, 'owner', { bins: { codex: '/never-executed/codex' }, now,
    readQuota: async () => { reads++; return available ? { observedAt: now(), windows: [{ label: '5 hours', usedPercent: 10, resetsAt: null }] } : undefined; } });
  const run = async () => { modelCalls++; return 'finished'; };
  const call = () => departmentCall(storage.db, 'owner', 'project', 'engineering', 'codex', kind => roster.checkQuota(kind), run, now);
  await assert.rejects(call(), error => isDepartmentUnavailable(error) && error.reason === 'provider_quota' && error.retryAt === now() + 120_000);
  assert.deepEqual([modelCalls, reads, calls().length], [0, 1, 0]);
  available = true;
  clock.value += 120_000;
  assert.equal(await call(), 'finished');
  assert.deepEqual([modelCalls, reads, calls().length], [1, 2, 1]);
  assert.equal(calls()[0].state, 'settled');
});

test('the background Codex slot spans preflight and execution across departments and forces a fresh next check', async t => {
  const { storage, clock, now, calls } = await fixture(t);
  let reads = 0, usage = 94, otherStarted = 0;
  const roster = new AgentRoster(storage.db, 'owner', { bins: { codex: '/fixture/codex' }, now,
    readQuota: async () => { reads++; return { observedAt: now(), windows: [{ label: '5 hours', usedPercent: usage, resetsAt: null }] }; } });
  const check = (kind, signal) => roster.checkQuota(kind, signal);
  const release = await acquireDepartmentQuota('owner', 'codex', check);
  const entered = Promise.withResolvers(), exit = Promise.withResolvers();
  const writing = departmentCall(storage.db, 'owner', 'project', 'operations.writer', 'codex', undefined,
    async () => { usage = 97; entered.resolve(); await exit.promise; return 'written'; }, now).finally(release);
  await entered.promise;
  const engineering = () => departmentCall(storage.db, 'owner', 'project', 'engineering', 'codex', check,
    async () => { otherStarted++; return 'done'; }, now);
  const rejection = assert.rejects(engineering(), error => isDepartmentUnavailable(error) && error.reason === 'provider_quota');
  try {
    await new Promise(setImmediate);
    assert.deepEqual([reads, otherStarted, calls().length], [1, 0, 1], 'the second department is waiting, not reading or reserving');
  } finally { exit.resolve(); }
  assert.equal(await writing, 'written');
  await rejection;
  assert.deepEqual([reads, otherStarted, calls().length], [2, 0, 1], 'a fresh 97% reading blocks the second launch');
  usage = 80; clock.value += 120_000;
  assert.equal(await engineering(), 'done');
  assert.equal(await engineering(), 'done');
  assert.deepEqual([reads, otherStarted, calls().length], [4, 2, 3], 'permitted readings are never reused, even at the same timestamp');
});

test('an unavailable fresh Codex probe cannot use a cached dashboard reading for admission', async t => {
  const { storage, now, calls } = await fixture(t);
  let reads = 0;
  const roster = new AgentRoster(storage.db, 'owner', { bins: { codex: '/fixture/codex' }, now,
    readQuota: async () => ++reads === 1
      ? { observedAt: now(), windows: [{ label: '5 hours', usedPercent: 10, resetsAt: null }] } : undefined });
  await roster.refreshQuotas(true, ['codex']);
  await assert.rejects(departmentCall(storage.db, 'owner', 'project', 'engineering', 'codex', kind => roster.checkQuota(kind),
    async () => assert.fail('a cached dashboard reading must not admit a call'), now),
  error => isDepartmentUnavailable(error) && error.reason === 'provider_quota');
  assert.deepEqual([reads, calls().length], [2, 0]);
});

test('cancelling a queued Codex caller skips the check, frees its place and never reserves a call', async t => {
  const { storage, now, calls } = await fixture(t);
  let checks = 0;
  const check = async () => { checks++; };
  const release = await acquireDepartmentQuota('owner', 'codex', check);
  const stop = new AbortController();
  const call = signal => departmentCall(storage.db, 'owner', 'project', 'engineering', 'codex', check,
    async () => 'done', now, signal);
  const pending = assert.rejects(call(stop.signal), { name: 'AbortError' });
  const next = call();
  stop.abort();
  try {
    await pending;
    assert.deepEqual([checks, calls().length], [1, 0]);
  } finally { release(); }
  assert.equal(await next, 'done');
  assert.deepEqual([checks, calls().length], [2, 1]);
});

for (const change of ['pause', 'limit']) test(`admission rechecks a ${change} change made while provider quota is awaited`, async t => {
  const { storage, now, calls } = await fixture(t);
  let entered;
  let release;
  const checking = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  let modelCalls = 0;
  const pending = departmentCall(storage.db, 'owner', 'project', 'engineering', 'codex', async () => { entered(); await gate; },
    async () => { modelCalls++; return 'done'; }, now);
  await checking;
  if (change === 'pause') storage.db.prepare("UPDATE projects SET state='paused' WHERE owner_id='owner' AND id='project'").run();
  else setCallLimit(storage.db, 'owner', 'engineering', 0);
  const rejected = assert.rejects(pending, error => change === 'pause'
    ? !isDepartmentUnavailable(error) && /暂停/.test(error.message)
    : isDepartmentUnavailable(error) && error.reason === 'daily_call_limit');
  release();
  await rejected;
  assert.deepEqual([modelCalls, calls().length], [0, 0], 'a denied admission leaves no held call or model side effect');
});

test('concurrent admissions cannot both consume the last daily slot', async t => {
  const { storage, now, calls } = await fixture(t);
  setCallLimit(storage.db, 'owner', 'engineering', 1);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let modelCalls = 0;
  const call = () => departmentCall(storage.db, 'owner', 'project', 'engineering', 'codex', async () => gate,
    async () => { modelCalls++; return 'done'; }, now);
  const first = call();
  const second = call();
  const results = Promise.allSettled([first, second]);
  release();
  const settled = await results;
  assert.equal(settled.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(settled.filter(result => result.status === 'rejected' && isDepartmentUnavailable(result.reason)).length, 1);
  assert.deepEqual([modelCalls, calls().length, calls()[0].state], [1, 1, 'settled']);
});

test('a typed resource error thrown after the model starts cannot masquerade as safe admission retry', async t => {
  const { storage, now, calls } = await fixture(t);
  const downstream = new DepartmentUnavailable('provider_quota', now() + 120_000);
  let modelCalls = 0;
  await assert.rejects(departmentCall(storage.db, 'owner', 'project', 'operations.writer', 'codex', undefined,
    async record => { modelCalls++; record('{"type":"turn.completed","usage":{"output_tokens":9}}'); throw downstream; }, now),
  error => !isDepartmentUnavailable(error) && error.cause === downstream);
  assert.equal(modelCalls, 1);
  assert.deepEqual([calls().length, calls()[0].state, calls()[0].finished_at], [1, 'unknown', now()]);
  assert.deepEqual(JSON.parse(calls()[0].usage), [{ output_tokens: 9 }]);
});

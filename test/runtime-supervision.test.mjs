import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { Runtime, RuntimeInvariantError } from '../dist/core/runtime.js';

const none = () => undefined;
const no = () => false;
const token = 'runtime-supervision-fixture-token';
const secret = 'fixture private text must not leak';

function fixture() {
  const calls = { command: 0 };
  const governance = {
    claimPlanning: none, claimExecution: none, nextVerification: none,
    nextPublicationReconciliation: none, nextLocalDeploymentCheck: none,
    produceDueBrief: no, produceDueAttention: no, produceDueSecretary: no,
    status: () => [], localCapacity: () => ({}), portfolioBudget: () => ({}), planningAllowance: () => ({}),
    command: () => { calls.command++; return { verdict: 'allow' }; },
  };
  const runtime = new Runtime(governance, async () => {}, {}, {}, 0);
  return { governance, runtime, calls };
}

async function until(condition, maximumMs = 3000) {
  const deadline = Date.now() + maximumMs;
  while (!condition() && Date.now() < deadline) await delay(10);
  assert.ok(condition(), 'condition did not become true before the deadline');
}

async function listen(t, governance, runtime) {
  const server = controlServer(governance, { ownerId: 'fixture', token, runtimeHealth: () => runtime.health() });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = 'http://127.0.0.1:' + server.address().port;
  return {
    server, url,
    get: (path, method = 'GET') => fetch(url + path, { method, headers: { authorization: 'Bearer ' + token } }),
  };
}

test('a failing observer degrades locally with backoff, peers and timers continue, then health clears', async t => {
  const { governance, runtime } = fixture();
  const api = await listen(t, governance, runtime);
  const stop = new AbortController();
  let observed = 0, healthy = 0, healthyAtTimer;
  const run = runtime.run(stop.signal, [
    { id: 'failing-observer', step: async () => { if (++observed === 1) throw new Error(secret); return false; } },
    { id: 'busy-peer', step: async () => ++healthy <= 30_000 },
  ]);
  t.after(async () => { stop.abort(); await run; });
  setTimeout(() => { healthyAtTimer = healthy; }, 0);
  await until(() => healthyAtTimer !== undefined);
  assert.ok(healthyAtTimer < 30_000, 'sustained ready work must yield to the event loop');
  assert.ok(healthy > 1);
  assert.equal(observed, 1, 'failing observer should wait before retry');
  const response = await api.get('/v1/runtime/health');
  assert.equal(response.status, 200);
  const degraded = await response.json();
  assert.equal(degraded.state, 'degraded');
  assert.deepEqual(degraded.degraded.map(({ worker, failures, code }) => ({ worker, failures, code })),
    [{ worker: 'failing-observer', failures: 1, code: 'observer_failed' }]);
  assert.equal(JSON.stringify(degraded).includes(secret), false);
  await until(() => observed > 1);
  assert.deepEqual(runtime.health(), { state: 'ready', degraded: [] });
  stop.abort();
  await run;
  assert.equal(runtime.health().state, 'stopped');
});

test('fatal invariant immediately fences and degrades HTTP while an observer is still unwinding', async t => {
  const { governance, runtime, calls } = fixture();
  const api = await listen(t, governance, runtime);
  let finish, fail, heldAborted = false, warned = 0, finished = false;
  const hold = new Promise(resolve => { finish = resolve; });
  const trigger = new Promise(resolve => { fail = resolve; });
  const run = runtime.run(new AbortController().signal, [
    { id: 'uncooperative', step: async signal => {
      signal.addEventListener('abort', () => { heldAborted = true; }, { once: true });
      await hold;
      return false;
    } },
    { id: 'fatal-fixture', step: async () => {
      await trigger;
      throw new RuntimeInvariantError(secret);
    } },
  ], () => { warned++; }).finally(() => { finished = true; });
  t.after(() => { finish(); fail(); });
  void run.catch(() => undefined);
  const started = once(api.server, 'request');
  let upload;
  const pending = new Promise((resolve, reject) => {
    upload = request(api.url + '/v1/commands', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'content-length': 2 },
    }, response => { response.resume(); response.once('end', () => resolve(response.statusCode)); });
    upload.on('error', reject);
    upload.write('{'); // The mutation admitted before failure must not proceed after its slow body arrives.
    t.after(() => upload.destroy());
  });
  await started;
  fail();
  await until(() => heldAborted && warned === 1);
  upload.end('}');
  assert.equal(finished, false, 'an in-process worker must not outlive the storage lock');
  const readiness = await api.get('/v1/runtime/health');
  assert.equal(readiness.status, 503);
  const health = await readiness.json();
  assert.deepEqual(health, { state: 'fatal', degraded: [], fatal: { worker: 'fatal-fixture', code: 'runtime_worker_failed' } });
  assert.equal(JSON.stringify(health).includes(secret), false);
  const status = await api.get('/v1/status');
  assert.equal(status.status, 200, 'fatal health remains readable for the workbench');
  assert.deepEqual((await status.json()).runtime, health);
  assert.equal((await api.get('/v1/commands', 'POST')).status, 503);
  assert.equal(await pending, 503);
  assert.equal(calls.command, 0);
  finish();
  await assert.rejects(run, { message: 'runtime_worker_failed' });
});

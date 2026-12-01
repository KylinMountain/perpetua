import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Governance } from '../dist/core/governance.js';
import { loopbackModelPlanner } from '../dist/core/local-planner.js';
import { FixtureAdapter, FixtureVerifier, fixturePlanner, Runtime } from '../dist/core/runtime.js';
import { Storage } from '../dist/core/storage.js';

test('local model selects only a scoped goal, retains daily debits across restart, and aborts on revoke', { timeout: 8_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'perpetua-local-planner-'));
  const path = join(dir, 'state.sqlite');
  let storage = await Storage.open(path);
  const requested = [];
  const entered = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requested.push({ path: request.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
    if (requested.length === 2) {
      response.once('close', disconnected.resolve);
      response.flushHeaders();
      entered.resolve();
      return;
    }
    response.end(JSON.stringify({ done: true, message: { role: 'assistant', content: JSON.stringify({ goalId: 'second', reason: 'Second has evidence' }) } }));
  });
  server.listen(0, '127.0.0.1');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await once(server, 'listening');
  let now = 1_000;
  const clock = { now: () => now };
  let kernel = new Governance(storage, clock);
  const makeRuntime = () => new Runtime(kernel, fixturePlanner, new FixtureAdapter(dir, clock), new FixtureVerifier(dir),
    2, 2_000, { ownerId: 'owner', plan: loopbackModelPlanner(server.address().port) });
  let runtime = makeRuntime();
  let version;
  let serial = 0;
  const send = (type, payload) => {
    const result = kernel.command('owner', { projectId: 'garden', version: 1, type, commandId: `model-${++serial}`, payload,
      ...(version ? { expectedVersion: version } : {}) });
    assert.equal(result.verdict, 'allow', result.reason);
    version = result.entityVersion;
  };
  send('CreateProject', { title: 'Garden', workspace: '/private/example-workspace' });
  send('ActivateCharter', { purpose: 'Validate model planning', reportIntervalMs: 60_000 });
  send('SetBudget', { units: 3 });
  for (const goalId of ['first', 'second', 'ungranted']) {
    send('SetGoal', { goalId, title: goalId, baseline: 'None', target: 'Verified', reviewIntervalMs: 1000,
      criteria: { kind: 'fixtureValue', expected: 'fixed-artifact' } });
    if (goalId !== 'ungranted') send('GrantMandate', { goalId, action: 'fixture.write', maxUnits: 1, expiresAt: 200_000_000 });
  }
  send('ConfigureLocalPlanner', { model: 'fixture:model', maxCallsPerDay: 1, expiresAt: 200_000_000 });
  for (let step = 0; step < 4; step++) assert.equal(await runtime.tick(), true);
  assert.equal(requested.length, 1);
  const request = requested[0];
  assert.equal(request.path, '/api/chat');
  assert.equal(request.body.model, 'fixture:model');
  assert.equal(request.body.tools, undefined);
  assert.deepEqual(JSON.parse(request.body.messages[1].content).goals.map(goal => goal.id), ['first', 'second']);
  assert.ok(!JSON.stringify(request).includes('/private/example-workspace'));
  assert.equal(kernel.status('owner')[0].tasks[0].goalId, 'second');
  assert.equal(kernel.status('owner')[0].outcomes.length, 1);
  assert.equal(kernel.status('owner')[0].wake.dueAt, 86_400_000);

  storage.close();
  storage = await Storage.open(path);
  kernel = new Governance(storage, clock);
  kernel.recover();
  runtime = makeRuntime();
  send('UpdatePriority', { priority: 2 });
  assert.equal(await runtime.tick(), true);
  assert.equal(requested.length, 1);
  assert.equal(kernel.status('owner')[0].localPlanner.usedCalls, 1);

  now = 86_400_000;
  const pending = runtime.tick();
  await entered.promise;
  send('RevokeLocalPlanner', {});
  await disconnected.promise;
  assert.equal(await pending, true);
  assert.equal(await runtime.tick(), true);
  assert.equal(kernel.status('owner')[0].tasks.length, 1);
  assert.equal(kernel.status('owner')[0].localPlanner.usedCalls, 1);
  assert.equal(kernel.events('owner', 0).filter(event => event.type === 'planning.model_call_reserved').length, 2);
});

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

test('a shared model allowance fails closed, admits atomically and fences stale observations', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'perpetua-planning-allowance-'));
  const path = join(dir, 'employee.sqlite');
  const primary = await Storage.open(path);
  const second = await Storage.open(path);
  t.after(() => { primary.close(); second.close(); rmSync(dir, { recursive: true, force: true }); });
  let now = 1_000;
  const clock = { now: () => now };
  const kernel = new Governance(primary, clock);
  const peer = new Governance(second, clock);
  let version = 0;
  let serial = 0;
  const send = (projectId, type, payload, verdict = 'allow') => {
    const result = kernel.command('owner', { type, payload, projectId, version: 1, commandId: `allowance-${++serial}`,
      ...(version ? { expectedVersion: version } : {}) });
    assert.equal(result.verdict, verdict, result.reason);
    if (result.verdict === 'allow') version = result.entityVersion;
    return result;
  };
  for (const projectId of ['garden', 'studio']) {
    version = 0;
    send(projectId, 'CreateProject', { title: projectId, workspace: '/fixture' });
    send(projectId, 'ActivateCharter', { purpose: 'Share planner allowance', reportIntervalMs: 60_000 });
    send(projectId, 'SetBudget', { units: 3 });
    send(projectId, 'SetGoal', { goalId: 'goal', title: 'Goal', baseline: 'None', target: 'Evidence', reviewIntervalMs: 1_000,
      criteria: { kind: 'fixtureValue', expected: 'Expected' } });
    send(projectId, 'GrantMandate', { goalId: 'goal', action: 'fixture.write', maxUnits: 1, expiresAt: 10_000 });
    send(projectId, 'ConfigureLocalPlanner', { model: 'fixture', maxCallsPerDay: 5, expiresAt: 10_000 });
  }
  const allowance = (reading, validUntil = 2_000, observedAt = now, verdict = 'allow') => send('studio', 'RecordLocalPlanningAllowance',
    { reading, observedAt, validUntil, evidenceDigest: 'a'.repeat(64) }, verdict);
  const hold = (governance, input, reason) => {
    const admission = governance.admitLocalPlanning(input, true);
    assert.equal(admission.mode, 'hold');
    assert.equal(admission.hold.reason, reason);
    governance.holdPlanning(input, admission.hold);
  };
  allowance({ state: 'unknown' });
  hold(kernel, kernel.claimPlanning(), 'local_planning_allowance_unknown');
  hold(peer, peer.claimPlanning(), 'local_planning_allowance_unknown');
  assert.equal(kernel.planningAllowance('owner').usedCalls, 0);
  assert.equal(kernel.planningAllowance('another-owner'), null);

  now++;
  allowance({ state: 'unknown', conservativeCalls: 1 });
  const garden = kernel.claimPlanning(), studio = peer.claimPlanning();
  assert.notEqual(garden.projectId, studio.projectId);
  const admitted = kernel.admitLocalPlanning(garden, true);
  assert.equal(admitted.mode, 'model');
  hold(peer, studio, 'local_planning_allowance_exhausted');
  assert.equal(kernel.planningAllowance('owner').usedCalls, 1);
  assert.equal(kernel.localPlanningMayContinue(garden, admitted.version), true);
  assert.equal(allowance({ state: 'known', remainingCalls: 0 }, 2_000, now, 'deny').reason, 'local_planning_allowance_not_newer');
  now++;
  allowance({ state: 'known', remainingCalls: 0 });
  assert.equal(kernel.localPlanningMayContinue(garden, admitted.version), false);
  kernel.holdPlanning(garden, { reason: 'local_planner_context_changed' });
  hold(peer, peer.claimPlanning(), 'local_planning_allowance_exhausted');
  hold(kernel, kernel.claimPlanning(), 'local_planning_allowance_exhausted');

  now++;
  allowance({ state: 'known', remainingCalls: 5 }, now + 1);
  const expiring = kernel.claimPlanning();
  const last = kernel.admitLocalPlanning(expiring, true);
  assert.equal(last.mode, 'model');
  now++;
  assert.equal(kernel.localPlanningMayContinue(expiring, last.version), false);
  hold(peer, peer.claimPlanning(), 'local_planning_allowance_expired');
  assert.equal(kernel.planningAllowance('owner').status, 'expired');
  assert.deepEqual(primary.db.prepare('SELECT allowance_version FROM local_planner_calls ORDER BY started_at').all()
    .map(item => item.allowance_version), [2, 4]);
});

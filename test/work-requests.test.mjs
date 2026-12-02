import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { localFixtureNode } from '../dist/core/local-placement.js';
import { FixtureAdapter, FixtureVerifier } from '../dist/core/runtime.js';
import { Storage } from '../dist/core/storage.js';

test('cross-role handoffs require a single-use response, independent delivery, a mandate, and bounded dependencies', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'perpetua-work-request-'));
  const path = join(directory, 'employee.sqlite');
  let storage = await Storage.open(path);
  t.after(() => { storage.close(); rmSync(directory, { force: true, recursive: true }); });
  let now = 1_000;
  const clock = { now: () => now };
  let kernel = new Governance(storage, clock);
  const worker = new FixtureAdapter(join(directory, 'artifacts'), clock);
  const verifier = new FixtureVerifier(join(directory, 'artifacts'));
  let serial = 0;
  let version;
  const send = (type, payload, expected = 'allow') => {
    const result = kernel.command('owner', { type, payload, projectId: 'garden', version: 1, commandId: `handoff-${++serial}`,
      ...(version ? { expectedVersion: version } : {}) });
    assert.equal(result.verdict, expected, result.reason);
    version = result.entityVersion;
    return result;
  };
  const propose = (requestId, dependencies, fromRole, toRole, deadline = 2_000, expected = 'allow') => {
    const token = randomBytes(32).toString('hex');
    const result = send('ProposeWorkRequest', { requestId, goalId: 'records', dependencies, fromRole, toRole,
      deadline, deliverable: `Scoped delivery for ${requestId}`, expected: `verified-${requestId}`, maxUnits: 1,
      evidenceDigest: 'a'.repeat(64), acceptanceDigest: createHash('sha256').update(token).digest('hex') }, expected);
    return { result, token };
  };
  const view = () => kernel.status('owner')[0];
  const work = id => view().workRequests.find(row => row.id === id);
  send('CreateProject', { title: 'Garden', workspace: '/fixture' });
  send('ActivateCharter', { purpose: 'Verify a cross-functional handoff', reportIntervalMs: 1_000 });
  send('SetGoal', { goalId: 'records', title: 'Records', baseline: 'None', target: 'Evidence',
    criteria: { kind: 'fixtureValue', expected: 'Goal evidence' }, reviewIntervalMs: 2_000 });
  send('SetBudget', { units: 5 });
  assert.equal(propose('self', ['self'], 'product', 'engineering', 2000, 'deny').result.reason, 'work_request_dependency_unavailable');
  const engineering = propose('build', [], 'product', 'engineering');
  const qa = propose('qa', ['build'], 'engineering', 'qa');
  const analytics = propose('measure', ['qa'], 'qa', 'analytics');
  assert.equal(propose('too-deep', ['measure'], 'analytics', 'operations', 2000, 'deny').result.reason, 'work_request_depth_exceeded');
  assert.throws(() => storage.db.exec(`INSERT INTO work_request_dependencies VALUES ('owner','garden','build','qa')`), /earlier assignment/);
  const declined = propose('decline', [], 'product', 'research');
  const expiring = propose('expire', [], 'research', 'qa', 1_500);
  for (const token of [engineering.token, qa.token]) assert.ok(!JSON.stringify(view()).includes(token));
  const server = controlServer(kernel, { ownerId: 'owner', token: 'owner-only-token' });
  server.listen(0, '127.0.0.1');
  const closed = new Promise(resolve => server.once('close', resolve));
  t.after(async () => { if (server.listening) server.close(); await closed; });
  await once(server, 'listening');
  const respond = (requestId, token, response = 'accept') => fetch(`http://127.0.0.1:${server.address().port}/v1/work-requests/${requestId}/${response}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal((await respond('qa', engineering.token)).status, 403);
  assert.equal((await respond('build', 'owner-only-token')).status, 403);
  assert.equal((await respond('build', engineering.token)).status, 200);
  assert.equal((await respond('build', engineering.token)).status, 403);
  assert.equal((await respond('qa', qa.token)).status, 200);
  assert.equal((await respond('decline', declined.token, 'reject')).status, 200);
  assert.equal(work('decline').state, 'rejected');
  assert.equal(work('qa').state, 'blocked');
  assert.equal(kernel.claimExecution(), undefined);
  assert.equal(view().committedUnits, 0);
  server.close();
  await closed;
  storage.close();
  storage = await Storage.open(path);
  kernel = new Governance(storage, clock);
  kernel.recover();
  send('GrantMandate', { goalId: 'records', maxUnits: 1, action: 'fixture.write', expiresAt: 3_000 });
  const complete = async (instruction, valid = true) => {
    const execution = kernel.claimExecution();
    assert.equal(execution.instruction, instruction);
    assert.equal(kernel.authorizeExecution(execution), true);
    assert.equal(kernel.submitExecution(execution, await worker.start(valid ? execution : { ...execution, instruction: 'wrong' })), true);
    const proof = kernel.nextVerification();
    assert.equal(kernel.submitVerification(proof, await verifier.verify(proof)), true);
  };
  await complete('verified-build');
  assert.equal(work('build').state, 'completed');
  await complete('verified-qa');
  assert.equal(work('qa').state, 'completed');
  assert.equal(kernel.respondWorkRequest('owner', 'measure', analytics.token, 'accepted'), true);
  await complete('verified-measure', false);
  assert.equal(work('measure').state, 'blocked');
  assert.equal(view().outcomes.length, 0);
  assert.equal(view().committedUnits, 3);
  assert.equal(kernel.respondWorkRequest('owner', 'expire', expiring.token, 'accepted'), true);
  const old = kernel.claimExecution();
  assert.ok(old);
  assert.equal(view().committedUnits, 4);
  now = 1_500;
  assert.equal(kernel.claimExecution(), undefined);
  assert.equal(kernel.authorizeExecution(old), false);
  assert.equal(work('expire').state, 'expired');
  assert.equal(view().committedUnits, 3);
  const late = propose('late', [], 'research', 'qa', 1_600);
  assert.equal(kernel.respondWorkRequest('owner', 'late', late.token, 'accepted'), true);
  const running = kernel.claimExecution();
  assert.equal(kernel.authorizeExecution(running), true);
  assert.equal(kernel.submitExecution(running, await worker.start(running)), true);
  now = 1_601;
  const proof = kernel.nextVerification();
  assert.equal(kernel.submitVerification(proof, await verifier.verify(proof)), true);
  assert.equal(work('late').state, 'expired');
  assert.equal(work('late').evaluationId, null);
  assert.equal(view().tasks.find(row => row.id === work('late').taskId).state, 'accepted');
  now = 2_000;
  assert.equal(kernel.produceDueBrief(), true);
  assert.equal(kernel.briefs('owner', 0)[0].snapshot.workRequests.find(row => row.id === 'build').state, 'completed');
});

test('goal and DSH handoff mandates remain independent at admission and launch', async t => {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const kernel = new Governance(storage, { now: () => 1000 }, localFixtureNode(1, undefined, 'owner', true));
  let version;
  let serial = 0;
  const send = (type, payload, verdict = 'allow') => {
    const decision = kernel.command('owner', { type, payload, projectId: 'garden', version: 1, commandId: `separation-${++serial}`,
      ...(version ? { expectedVersion: version } : {}) });
    assert.equal(decision.verdict, verdict, decision.reason);
    version = decision.entityVersion;
    return decision;
  };
  send('CreateProject', { title: 'Garden', workspace: '/fixture' });
  send('ActivateCharter', { purpose: 'Verify exact DSH authority', reportIntervalMs: 60000 });
  const criteria = { kind: 'dshText', prompt: 'Submit fixed text', expected: 'Verified' };
  send('SetGoal', { goalId: 'goal', title: 'Goal', baseline: 'None', target: 'Evidence', criteria, reviewIntervalMs: 2000 });
  send('SetBudget', { units: 2 });
  send('GrantMandate', { goalId: 'goal', action: 'dsh.text', maxUnits: 1, expiresAt: 5000 });
  for (const requestId of ['approved', 'waiting']) {
    const token = randomBytes(32).toString('hex');
    const request = { requestId, goalId: 'goal', fromRole: 'research', toRole: 'qa', deliverable: 'Verified text',
      maxUnits: 1, dependencies: [], deadline: 3000, expected: criteria.expected, evidenceDigest: 'a'.repeat(64),
      acceptanceDigest: createHash('sha256').update(token).digest('hex') };
    assert.equal(send('ProposeWorkRequest', { ...request, expected: 'Changed' }, 'deny').reason, 'work_request_criterion_mismatch');
    send('ProposeWorkRequest', request);
    assert.equal(kernel.respondWorkRequest('owner', requestId, token, 'accepted'), true);
  }
  assert.equal(kernel.claimExecution(), undefined);
  send('GrantDshWorkRequestMandate', { requestId: 'approved', expiresAt: 2500 });
  const claimed = kernel.claimExecution();
  assert.ok(claimed.dshText);
  assert.equal(claimed.instruction, criteria.prompt);
  send('RevokeMandate', { goalId: 'goal' });
  assert.equal(kernel.authorizeExecution(claimed), true);
  assert.equal(kernel.dshExecutionMayContinue(claimed), true);
  const requests = kernel.status('owner')[0].workRequests;
  assert.ok(requests[0].taskId);
  assert.equal(requests[1].taskId, null);
  send('RevokeDshWorkRequestMandate', { requestId: 'approved' });
  assert.equal(kernel.dshExecutionMayContinue(claimed), false);
  assert.equal(kernel.submitExecution(claimed, { state: 'unknown', localStopped: true }), true);
  assert.equal(kernel.claimExecution(), undefined);
  assert.equal(kernel.status('owner')[0].tasks.length, 1);
});

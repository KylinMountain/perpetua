import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { codexTextNode, codexTextReceipt, verifyCodexText } from '../dist/core/codex-text.js';
import { Governance } from '../dist/core/governance.js';
import { localFixtureNode } from '../dist/core/local-placement.js';
import { Storage } from '../dist/core/storage.js';
import { assessCodexQuota, parseCodexQuota } from '../dist/core/codex-quota.js';

const hash = text => createHash('sha256').update(text).digest('hex');
const goal = { goalId: 'inspect', title: 'Inspect', baseline: 'Pending', target: 'Verified',
  criteria: { kind: 'fixtureValue', expected: 'finished' }, reviewIntervalMs: 60_000 };

const quota = (usedPercent = 10, observedAt = 1_000) => ({ observedAt, windows: [{ usedPercent, resetsAt: 60 }] });

function sender(call, projectId = 'pilot') {
  let serial = 0;
  let version;
  return async (type, payload, expected = 'allow') => {
    const decision = await call({ type, payload, version: 1, commandId: `codex-test-${projectId}-${++serial}`, projectId,
      ...(version ? { expectedVersion: version } : {}) });
    assert.equal(decision.verdict, expected, decision.reason);
    version = decision.entityVersion;
    return decision;
  };
}

async function activate(send) {
  await send('CreateProject', { title: 'Pilot', workspace: '/synthetic-workspace' });
  await send('ActivateCharter', { purpose: 'Verify a provider turn', reportIntervalMs: 60_000 });
  await send('SetGoal', goal);
  await send('SetBudget', { units: 1 });
}

test('Codex receipts bind the operation, reject tool activity and preserve metering on an output mismatch', () => {
  const usage = { input_tokens: 100, cached_input_tokens: 25, output_tokens: 12 };
  const head = [{ type: 'thread.started', thread_id: randomUUID() }, { type: 'turn.started' }];
  const finish = [{ type: 'item.completed', item: { type: 'agent_message', text: ' yes ' } }, { type: 'turn.completed', usage }];
  const wire = entries => entries.map(entry => JSON.stringify(entry)).join('\n');
  const proof = codexTextReceipt(wire([...head, ...finish]), 'operation');
  assert.deepEqual(verifyCodexText(proof, 'operation', hash('yes')), { matches: true, usage });
  assert.deepEqual(verifyCodexText(proof, 'operation', hash('no')), { matches: false, usage });
  assert.equal(verifyCodexText(proof, 'unrelated-operation', hash('yes')), undefined);
  assert.equal(codexTextReceipt(wire([...head, { type: 'item.completed', item: { type: 'command_execution' } }, ...finish]), 'operation'), undefined);
  assert.equal(codexTextReceipt(wire([...head, finish[1], finish[0]]), 'operation'), undefined);
});

test('Codex starts only with scoped capability, explicit authorization and available budget', async t => {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const clock = { now: () => 1_000 };
  const local = localFixtureNode();
  let kernel = new Governance(storage, clock, local);
  const send = sender(command => kernel.command('owner', command));
  await activate(send);
  const payload = { goalId: goal.goalId, prompt: 'Reply with yes.', expectedSha256: hash('yes'), expiresAt: 2_000 };
  assert.equal((await send('RequestCodexText', payload, 'deny')).reason, 'codex_text_unavailable');
  kernel = new Governance(storage, clock, codexTextNode(local, process.execPath));
  await send('RequestCodexText', payload);
  assert.equal((await send('RequestCodexText', payload, 'deny')).reason, 'insufficient_budget');
  const execution = kernel.claimExecution();
  assert.equal(execution.codexText, true);
  assert.equal(kernel.authorizeExecution({ ...execution, instruction: 'forged' }), false);
  assert.equal(kernel.authorizeExecution(execution, quota()), true);
  assert.equal(kernel.codexExecutionMayContinue(execution), true);
  await send('RevokeLocalNode', {});
  assert.equal(kernel.codexExecutionMayContinue(execution), false);
  assert.equal(kernel.submitExecution(execution, { state: 'succeeded', used: 1, artifactRef: execution.operationId }), true);
  assert.equal(kernel.status('owner')[0].tasks[0].reservationState, 'pending_reconciliation');
  assert.equal(kernel.nextVerification(), undefined);
});

test('default account windows must be current, and any exhausted window blocks launch', () => {
  const limits = { primary: { usedPercent: 10, resetsAt: 60 }, secondary: { usedPercent: 95, resetsAt: 120 } };
  const reading = parseCodexQuota(limits, 1_000);
  assert.equal(assessCodexQuota(reading, 1_000).status, 'ceiling_reached');
  assert.equal(assessCodexQuota(quota(94.9), 1_000).status, 'available');
  assert.equal(assessCodexQuota(quota(), 12_000).status, 'unavailable');
  assert.equal(assessCodexQuota(quota(10, 60_000), 60_000).status, 'unavailable');
  assert.equal(assessCodexQuota(quota(-1), 1_000).status, 'unavailable');
  assert.equal(parseCodexQuota({ primary: limits.primary, secondary: { usedPercent: 0, resetsAt: null } }, 1_000), undefined);
});

test('two project workers share one account slot and denied quota releases the reservation without a launch', async t => {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const node = codexTextNode(localFixtureNode(2), process.execPath);
  const clock = { now: () => 1_000 };
  const kernel = new Governance(storage, clock, node);
  const second = new Governance(storage, clock, node);
  const send = sender(command => kernel.command('owner', command));
  const sendPeer = sender(command => second.command('owner', command), 'peer');
  for (const command of [send, sendPeer]) {
    await activate(command);
    await command('RequestCodexText', { goalId: goal.goalId, prompt: 'Reply with yes.', expectedSha256: hash('yes'), expiresAt: 2_000 });
  }
  const first = kernel.claimExecution();
  assert.equal(second.claimExecution(), undefined);
  assert.equal(kernel.authorizeExecution(first, quota(95)), false);
  const peer = second.claimExecution();
  assert.notEqual(peer.projectId, first.projectId);
  assert.equal(second.authorizeExecution(peer), false);
  const status = kernel.status('owner');
  assert.ok(status.every(project => project.tasks[0].dispatchState === 'cancelled' && project.tasks[0].reservationState === 'released'));
  const events = kernel.events('owner', 0);
  assert.deepEqual(events.filter(event => event.type === 'codex.quota_checked').map(event => event.payload.status), ['ceiling_reached', 'unavailable']);
  assert.equal(events.some(event => event.type === 'dispatch.launch_committed'), false);
});

test('the employee daemon sends a synthetic Codex turn and independently verifies its receipt', {
  skip: process.env.PERPETUA_RUN_CODEX_DAEMON !== '1', timeout: 32_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'perpetua-codex-daemon-'));
  const token = randomUUID();
  const daemon = spawn(process.execPath, ['dist/cli.js', 'employee', 'start', '0'], { stdio: ['ignore', 'pipe', 'inherit'], env: {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: root, PERPETUA_CONTROL_TOKEN: token,
    PERPETUA_EMPLOYEE_DB: join(root, 'employee.sqlite'), PERPETUA_CODEX_BIN: process.env.PERPETUA_CODEX_BIN,
  } });
  const closed = once(daemon, 'close');
  t.after(async () => {
    daemon.kill('SIGTERM');
    await closed;
    await rm(root, { recursive: true, force: true });
  });
  const lines = createInterface({ input: daemon.stdout });
  const [line] = await Promise.race([once(lines, 'line'), closed.then(() => { throw new Error('Employee daemon exited early'); })]);
  const { address } = JSON.parse(line);
  const url = `http://127.0.0.1:${address.port}/v1`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const send = sender(async command => (await fetch(`${url}/commands`, { method: 'POST', headers, body: JSON.stringify(command) })).json());
  await activate(send);
  const marker = `PERPETUA-${randomUUID().slice(0, 8)}`;
  await send('RequestCodexText', { goalId: goal.goalId, prompt: `Reply with exactly ${marker}.`,
    expectedSha256: hash(marker), expiresAt: Date.now() + 30_000 });
  for (;;) {
    const { projects: [project] } = await (await fetch(`${url}/status`, { headers })).json();
    const task = project.tasks[0];
    if (['failed', 'blocked'].includes(task?.state)) assert.fail(`Codex verification ended as ${task.state}`);
    if (task?.state === 'accepted') {
      assert.equal(task.reservationState, 'settled');
      assert.equal(task.placementState, 'released');
      assert.equal(project.outcomes.length, 0);
      const { events } = await (await fetch(`${url}/events`, { headers })).json();
      const admission = events.find(event => event.type === 'codex.quota_checked');
      assert.equal(admission.payload.status, 'available');
      assert.equal(admission.payload.ceilingPercent, 95);
      assert.ok(events.indexOf(admission) < events.findIndex(event => event.type === 'dispatch.launch_committed'));
      const receipt = events.find(event => event.type === 'codex.turn_metered');
      assert.equal(receipt.payload.artifactRef, task.operationId);
      assert.ok(receipt.payload.usage.input_tokens > 0);
      break;
    }
    await delay(200);
  }
});

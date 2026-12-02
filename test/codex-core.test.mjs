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

const hash = text => createHash('sha256').update(text).digest('hex');
const goal = { goalId: 'inspect', title: 'Inspect', baseline: 'Pending', target: 'Verified',
  criteria: { kind: 'fixtureValue', expected: 'finished' }, reviewIntervalMs: 60_000 };

function sender(call) {
  let serial = 0;
  let version;
  return async (type, payload, expected = 'allow') => {
    const decision = await call({ type, payload, version: 1, commandId: `codex-test-${++serial}`, projectId: 'pilot',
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
  assert.equal(kernel.authorizeExecution(execution), true);
  assert.equal(kernel.codexExecutionMayContinue(execution), true);
  await send('RevokeLocalNode', {});
  assert.equal(kernel.codexExecutionMayContinue(execution), false);
  assert.equal(kernel.submitExecution(execution, { state: 'succeeded', used: 1, artifactRef: execution.operationId }), true);
  assert.equal(kernel.status('owner')[0].tasks[0].reservationState, 'pending_reconciliation');
  assert.equal(kernel.nextVerification(), undefined);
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
      const receipt = events.find(event => event.type === 'codex.turn_metered');
      assert.equal(receipt.payload.artifactRef, task.operationId);
      assert.ok(receipt.payload.usage.input_tokens > 0);
      break;
    }
    await delay(200);
  }
});

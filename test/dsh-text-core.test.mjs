import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { configuredDshText } from '../dist/core/dsh-text-adapter.js';

test('the DSH text adapter is opt-in and rejects a non-fixture endpoint', () => {
  assert.equal(configuredDshText({}), undefined);
  if (process.platform === 'darwin') {
    assert.throws(() => configuredDshText({
      PERPETUA_DSH_TEXT_BIN: '/fixture/dsh', PERPETUA_DSH_TEXT_PROVIDER: 'https://192.0.2.1:1234/',
    }), /loopback HTTP/);
  }
});

const binary = process.env.PERPETUA_TEST_DSH_BIN;
test('the Employee daemon verifies DSH text and scoped handoffs, and stops revoked work', {
  skip: !binary || process.platform !== 'darwin', timeout: 25_000,
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'perpetua-dsh-text-')));
  const processes = new Set();
  const prompts = [];
  const interruptions = new Map(['Wait for mandate revocation', 'Wait for commitment decision', 'Wait for handoff revocation',
    'Wait for node grant revocation'].map(prompt => [prompt, {
    contacted: Promise.withResolvers(), disconnected: Promise.withResolvers(),
  }]));
  const provider = createServer(async (request, response) => {
    const bytes = [];
    for await (const chunk of request) bytes.push(chunk);
    if (!request.url?.startsWith('/v1/messages')) {
      response.setHeader('content-type', 'application/json');
      response.end('{}');
      return;
    }
    const body = JSON.parse(Buffer.concat(bytes).toString());
    prompts.push(body);
    const hold = [...interruptions].find(([prompt]) => JSON.stringify(body.messages).includes(prompt))?.[1];
    response.setHeader('content-type', 'text/event-stream');
    if (hold) {
      response.once('close', () => hold.disconnected.resolve());
      response.flushHeaders();
      hold.contacted.resolve();
      return;
    }
    const usage = { input_tokens: 1, output_tokens: 1 };
    const frames = [
      { type: 'message_start', message: { id: 'msg-test', type: 'message', role: 'assistant', model: body.model,
        content: [], stop_reason: null, stop_sequence: null, usage } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Verified local response' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage },
      { type: 'message_stop' },
    ];
    response.end(frames.map(frame => 'event: ' + frame.type + '\ndata: ' + JSON.stringify(frame) + '\n\n').join(''));
  });
  const listening = once(provider, 'listening');
  provider.listen(0, '127.0.0.1');
  await listening;
  t.after(async () => {
    await Promise.all([...processes].map(async child => {
      const closed = once(child, 'close');
      child.kill('SIGKILL');
      await closed;
    }));
    provider.closeAllConnections();
    await new Promise(done => provider.close(done));
    rmSync(root, { recursive: true, force: true });
  });

  const ownerToken = 'employee-dsh-text-owner-fixture';
  const env = { PATH: dirname(process.execPath) + ':/usr/bin:/bin', HOME: root, TMPDIR: root,
    PERPETUA_EMPLOYEE_DB: join(root, 'employee.sqlite'), PERPETUA_CONTROL_TOKEN: ownerToken,
    PERPETUA_REQUIRE_LOCAL_NODE_GRANTS: '1',
    PERPETUA_DSH_TEXT_BIN: binary, PERPETUA_DSH_TEXT_PROVIDER: 'http://127.0.0.1:' + provider.address().port };
  async function start() {
    const child = spawn(process.execPath, ['dist/cli.js', 'employee', 'start', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    processes.add(child);
    let errors = '';
    child.stderr.on('data', data => { errors += data; });
    const closed = once(child, 'close').then(([code]) => { processes.delete(child); return code; });
    const lines = createInterface({ input: child.stdout });
    const ready = await Promise.race([
      once(lines, 'line').then(([value]) => JSON.parse(value)),
      closed.then(code => { throw new Error('Daemon exited ' + code + ': ' + errors); }),
    ]);
    return { child, closed, diagnostics: () => errors, url: 'http://127.0.0.1:' + ready.address.port + '/v1' };
  }
  let daemon = await start();
  const headers = { Authorization: 'Bearer ' + ownerToken, 'Content-Type': 'application/json' };
  const status = async () => (await (await fetch(daemon.url + '/status', { headers })).json()).projects[0];
  let version;
  async function owner(type, commandId, payload, expected = 'allow') {
    const response = await fetch(daemon.url + '/commands', { method: 'POST', headers, body: JSON.stringify({
      version: 1, commandId, projectId: 'garden', type, payload, ...(version ? { expectedVersion: version } : {}),
    }) });
    const result = await response.json();
    assert.equal(result.verdict, expected, JSON.stringify(result));
    version = result.entityVersion;
    return result;
  }
  async function awaitTaskState(goalId, state) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const task = (await status()).tasks.find(item => item.goalId === goalId);
      if (task?.state === state) return task;
      if (task?.state === 'blocked' || task?.state === 'failed') assert.fail(JSON.stringify(task) + '\n' + daemon.diagnostics());
      await delay(50);
    }
    assert.fail('Task did not reach ' + state + ': ' + JSON.stringify(await status()));
  }
  async function addGoal(goalId, prompt, expected, options = {}) {
    await owner('SetGoal', goalId, {
      goalId, title: goalId, baseline: 'No evidence', target: 'Checked output', reviewIntervalMs: 60_000,
      criteria: { kind: 'dshText', prompt, expected }, ...options,
    });
    const mandate = { goalId, maxUnits: 1, expiresAt: Date.now() + 60_000 };
    const wrong = await owner('GrantMandate', 'wrong-' + goalId, { ...mandate, action: 'fixture.write' }, 'deny');
    assert.equal(wrong.reason, 'mandate_action_mismatch');
    await owner('GrantMandate', 'authorize-' + goalId, { ...mandate, action: 'dsh.text' });
  }

  async function addHandoff(goalId, prompt, expected) {
    await owner('SetGoal', goalId, { goalId, title: goalId, baseline: 'No evidence', target: 'Verified handoff', reviewIntervalMs: 60_000,
      criteria: { kind: 'dshText', prompt, expected } });
    const token = randomBytes(32).toString('hex');
    await owner('ProposeWorkRequest', `propose-${goalId}`, { requestId: goalId, goalId, fromRole: 'research', toRole: 'qa',
      deliverable: 'Independently verified text', expected, maxUnits: 1, dependencies: [], deadline: Date.now() + 60_000,
      evidenceDigest: 'a'.repeat(64), acceptanceDigest: createHash('sha256').update(token).digest('hex') });
    const response = await fetch(`${daemon.url}/work-requests/${goalId}/accept`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    const count = prompts.length;
    await delay(300);
    assert.equal(prompts.length, count);
    assert.ok(!(await status()).tasks.some(task => task.goalId === goalId));
    await owner('GrantDshWorkRequestMandate', `authorize-${goalId}`, { requestId: goalId, expiresAt: Date.now() + 40_000 });
  }

  await owner('CreateProject', 'create', { title: 'Garden', workspace: '/unused-fixture' });
  await owner('ActivateCharter', 'charter', { purpose: 'Verify bounded DSH output', reportIntervalMs: 60_000 });
  await owner('SetBudget', 'budget', { units: 7 });
  await owner('GrantLocalNode', 'grant-node', { maxSlots: 1, expiresAt: Date.now() + 60_000 });
  await addGoal('first', 'Return a synthetic result', 'Verified local response');
  const first = await awaitTaskState('first', 'accepted');
  assert.match(first.dshSessionId, /^session-/);
  await addGoal('second', 'Return another synthetic result', 'wrong expected result');
  const second = await awaitTaskState('second', 'failed');
  assert.match(second.dshSessionId, /^session-/);
  assert.notEqual(second.dshSessionId, first.dshSessionId);
  assert.equal((await status()).outcomes.length, 1);
  await addHandoff('handoff', 'Return a synthetic handoff result', 'Verified local response');
  assert.match((await awaitTaskState('handoff', 'accepted')).dshSessionId, /^session-/);
  assert.equal((await status()).workRequests.find(item => item.id === 'handoff').state, 'completed');
  assert.equal((await status()).tasks.filter(item => item.goalId === 'handoff').length, 1);

  const stopped = new Map();
  for (const [goalId, prompt, revoke] of [
    ['third', 'Wait for mandate revocation', 'RevokeMandate'],
    ['fourth', 'Wait for commitment decision', 'DecideCommitment'],
    ['handoff-stop', 'Wait for handoff revocation', 'RevokeDshWorkRequestMandate'],
    ['fifth', 'Wait for node grant revocation', 'RevokeLocalNode'],
  ]) {
    const recurring = revoke === 'DecideCommitment';
    if (revoke === 'RevokeDshWorkRequestMandate') await addHandoff(goalId, prompt, 'Never verified');
    else await addGoal(goalId, prompt, 'Never verified', recurring ? { kind: 'maintenance', recurrence: { periodMs: 60_000 } } : {});
    const { contacted, disconnected } = interruptions.get(prompt);
    await contacted.promise;
    const running = await awaitTaskState(goalId, 'running');
    assert.match(running.dshSessionId, /^session-/);
    const commitment = (await status()).commitments.find(item => item.goalId === goalId);
    const payload = recurring ? { commitmentId: commitment.id, disposition: 'cancelled', reason: 'Owner ended this execution window' }
      : revoke === 'RevokeMandate' ? { goalId } : revoke === 'RevokeDshWorkRequestMandate' ? { requestId: goalId } : {};
    await owner(revoke, `revoke-${goalId}`, payload);
    await awaitTaskState(goalId, 'blocked');
    await disconnected.promise;
    stopped.set(goalId, running.dshSessionId);
  }
  daemon.child.kill('SIGTERM');
  assert.equal(await daemon.closed, 0);
  const requests = prompts.length;
  daemon = await start();
  const recovered = await status();
  for (const [goalId, session] of stopped) {
    const task = recovered.tasks.find(item => item.goalId === goalId);
    assert.equal(task.dispatchState, 'unknown');
    assert.equal(task.dshSessionId, session);
    assert.equal(task.placementState, 'released');
    assert.ok(task.stopRequestedAt);
  }
  assert.equal(recovered.localNodeAccess.slots, 0);
  assert.equal(recovered.committedUnits, 7);
  assert.equal(recovered.outcomes.length, 1);
  assert.equal(recovered.commitments.find(row => row.goalId === 'fourth').state, 'cancelled');
  await delay(600);
  assert.equal(prompts.length, requests);
  assert.ok(prompts.every(body => !body.tools?.length), JSON.stringify(prompts.map(body => body.tools?.map(tool => tool.name))));
  assert.ok(prompts.some(body => JSON.stringify(body.messages).includes('Return a synthetic result')));
  assert.ok(!JSON.stringify(prompts).includes(ownerToken));
  const events = [];
  for (let after = 0; ;) {
    const page = (await (await fetch(`${daemon.url}/events?after=${after}`, { headers })).json()).events;
    events.push(...page);
    if (page.length < 100) break;
    after = page.at(-1).sequence;
  }
  assert.equal(events.filter(event => event.type === 'dispatch.dsh_session_opened').length, 7);
  assert.deepEqual(events.filter(event => event.type === 'dispatch.stop_requested').map(event => event.payload.reason),
    ['mandate_revoked', 'commitment_closed', 'work_request_mandate_revoked', 'local_node_grant_revoked']);
  const firstLaunch = events.find(event => event.type === 'dispatch.launch_committed');
  const { operationId, epoch } = firstLaunch.payload;
  const output = JSON.parse(readFileSync(join(root, 'employee-artifacts', operationId), 'utf8'));
  assert.deepEqual(output.dshReceipt, { operationId, epoch, sessionId: first.dshSessionId });
  daemon.child.kill('SIGTERM');
  assert.equal(await daemon.closed, 0);
});

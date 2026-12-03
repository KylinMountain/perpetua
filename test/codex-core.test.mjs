import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { codexTextNode, codexTextReceipt, verifyCodexText } from '../dist/core/codex-text.js';
import { Governance } from '../dist/core/governance.js';
import { localFixtureNode } from '../dist/core/local-placement.js';
import { Storage } from '../dist/core/storage.js';
import { FixtureVerifier, readCodexSnapshot, recoverModelTextCompletions } from '../dist/core/runtime.js';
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

async function activate(send, workspace = '/synthetic-workspace') {
  await send('CreateProject', { title: 'Pilot', workspace });
  await send('ActivateCharter', { purpose: 'Verify a provider turn', reportIntervalMs: 60_000 });
  await send('SetGoal', goal);
  await send('SetBudget', { units: 1 });
}

test('snapshot input validates stored bytes, refuses binary data and sends only revision, paths and text', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-input-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const revision = 'a'.repeat(40);
  const save = async bytes => {
    const file = { path: 'marker.txt', sha256: hash(bytes), base64: bytes.toString('base64') };
    const data = JSON.stringify({ workspaceSnapshot: { revision, files: [file] } });
    await writeFile(join(dir, 'snapshot'), data);
    return { artifactRef: 'snapshot', evidenceDigest: hash(data) };
  };
  const original = await save(Buffer.from('合成文本'));
  assert.deepEqual(JSON.parse((await readCodexSnapshot(dir, original)).text), { revision, files: [{ path: 'marker.txt', text: '合成文本' }] });
  const binary = await save(Buffer.from([255]));
  assert.equal(await readCodexSnapshot(dir, original), undefined);
  await assert.rejects(readCodexSnapshot(dir, binary));
});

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
  assert.equal(kernel.modelTextExecutionMayContinue(execution), true);
  await send('RevokeLocalNode', {});
  assert.equal(kernel.modelTextExecutionMayContinue(execution), false);
  assert.equal(kernel.submitExecution(execution, { state: 'succeeded', used: 1, artifactRef: execution.operationId }), true);
  assert.equal(kernel.status('owner')[0].tasks[0].reservationState, 'pending_reconciliation');
  assert.equal(kernel.nextVerification(), undefined);
});

test('a Codex cost line links to metered evidence once and keeps its link across corrections', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perpetua-codex-finance-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'employee.sqlite');
  let storage = await Storage.open(path);
  t.after(() => storage.close());
  const kernel = new Governance(storage, { now: () => 1_000 }, codexTextNode(localFixtureNode(), process.execPath));
  const send = sender(command => kernel.command('owner', command));
  const peer = sender(command => kernel.command('owner', command), 'peer');
  await activate(send);
  await activate(peer);
  await send('RequestCodexText', { goalId: goal.goalId, prompt: 'Reply with yes.', expectedSha256: hash('yes'), expiresAt: 2_000 });
  const execution = kernel.claimExecution();
  assert.equal(kernel.authorizeExecution(execution, quota()), true);
  const usage = { input_tokens: 100, cached_input_tokens: 25, output_tokens: 12 };
  await writeFile(join(root, execution.operationId), JSON.stringify({
    codexText: { operationId: execution.operationId, sessionId: randomUUID(), value: 'yes', usage },
  }));
  assert.equal(kernel.submitExecution(execution, { state: 'succeeded', used: 1, artifactRef: execution.operationId }), true);
  const verification = kernel.nextVerification();
  const result = await new FixtureVerifier(root).verify(verification);
  assert.equal(kernel.submitVerification(verification, result), true);
  const metered = kernel.events('owner', 0).find(event => event.type === 'codex.turn_metered');
  const link = { operationId: execution.operationId, evidenceDigest: metered.payload.evidenceDigest };
  const receipt = { sourceId: 'synthetic-codex-account', receiptId: 'invoice-line-123', revision: 1, kind: 'direct_cost',
    currency: 'USD', occurredAt: 1_000, evidenceDigest: hash('billing evidence'), reading: { quality: 'unknown' }, codexUsage: link };
  const record = (value, expected = 'allow') => send('RecordFinanceReceipt', value, expected);
  assert.equal((await peer('RecordFinanceReceipt', receipt, 'deny')).reason, 'finance_codex_usage_unverified');
  assert.equal((await record({ ...receipt, codexUsage: { ...link, evidenceDigest: hash('wrong') } }, 'deny')).reason, 'finance_codex_usage_unverified');
  storage.db.exec(`CREATE TEMP TRIGGER reject_billing_audit BEFORE INSERT ON outbox WHEN NEW.type='finance.receipt_recorded'
    BEGIN SELECT RAISE(ABORT, 'billing audit unavailable'); END`);
  await assert.rejects(record(receipt), /billing audit unavailable/);
  assert.deepEqual(kernel.finance('owner', 0), []);
  storage.db.exec('DROP TRIGGER reject_billing_audit');
  assert.equal((await record(receipt)).reason, 'finance_receipt_recorded');
  assert.equal((await record(receipt)).reason, 'finance_receipt_already_recorded');
  assert.equal((await record({ ...receipt, receiptId: 'duplicate-turn' }, 'deny')).reason, 'finance_codex_usage_already_linked');
  const corrected = { ...receipt, revision: 2, reading: { quality: 'known', amountMinor: 7 }, evidenceDigest: hash('updated invoice') };
  const { codexUsage, ...unlinked } = corrected;
  assert.equal((await record(unlinked, 'deny')).reason, 'finance_usage_link_conflict');
  await record(corrected);
  assert.deepEqual(kernel.finance('owner', 0).map(row => [row.revision, row.amountMinor, row.codexUsage]), [[1, null, link], [2, 7, link]]);
  assert.equal(kernel.status('owner').find(project => project.id === 'pilot').finance[0].directCostMinor, '7');
  assert.equal(kernel.finance('other-owner', 0).length, 0);

  const originalTimestamp = storage.db.prepare('SELECT applied_at FROM schema_migrations WHERE version=40').get().applied_at;
  storage.db.exec(`DROP TABLE secretary_notification_attempts;
    DROP TABLE secretary_notification_deliveries;
    DROP TABLE engineering_delivery_attempts;
    DROP TABLE article_window_specs;
    DROP TABLE article_publication_evidence;
    DROP TABLE content_reviews;
    DROP TABLE operations_draft_jobs;
    DROP TABLE secretary_feed;
    DROP TABLE secretary_preferences;
    DROP TABLE project_directives;
    DROP TABLE department_report_receipts;
    DROP TABLE department_reports;
    DROP TABLE project_department;
    DROP TABLE project_session_pins;
    DROP TABLE workspace_settings;
    DROP TABLE wechat_reach_reports;
    DROP TABLE wechat_read_backfills;
    DROP TABLE engineering_stalls;
    ALTER TABLE employees DROP COLUMN name; ALTER TABLE employees DROP COLUMN department;
    ALTER TABLE employees DROP COLUMN instructions; ALTER TABLE employees DROP COLUMN preferred_runtime;
    DROP TABLE article_windows; DROP TABLE article_links; DROP TABLE engineering_editorial_handoffs; DROP TABLE engineering_attempt_history; DROP TABLE engineering_delivery; DROP TABLE engineering_scopes; DROP TABLE draft_approvals; DROP TABLE department_call_limits; DROP TABLE department_calls; DROP TABLE secretary_sessions;
    DROP TABLE secretary_notifications;
    DROP TABLE secretary_brief_notes;
    DROP TABLE secretary_messages;
    DROP TABLE engineering_patrol;
    DROP TABLE operations_publications;
    DROP TABLE operations_publish_hosts;
    DROP TABLE hosts;
    DROP TABLE agent_assignments;
    DROP TABLE operations_drafts;
    DROP TABLE topic_rounds;
    DROP TABLE operations_schedules;
    DROP TABLE reading_signals;
    DELETE FROM schema_migrations WHERE version>=38 AND version<>40;
    UPDATE schema_migrations SET version=38 WHERE version=40`);
  storage.close();
  storage = await Storage.open(path);
  const upgraded = new Governance(storage, { now: () => 1_000 });
  assert.equal(storage.db.prepare('SELECT applied_at FROM schema_migrations WHERE version=40').get().applied_at, originalTimestamp);
  assert.deepEqual(upgraded.finance('owner', 0).map(row => [row.revision, row.amountMinor, row.codexUsage]), [[1, null, link], [2, 7, link]]);
  assert.deepEqual(upgraded.wechatBackfills('owner', 0), []);
  assert.deepEqual(upgraded.wechatReachReports('owner', 0), []);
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

test('a recovered Codex dispatch holds capacity until the Owner confirms stop and keeps unsettled use', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perpetua-codex-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'employee.sqlite');
  let storage = await Storage.open(path);
  t.after(() => storage.close());
  const node = codexTextNode(localFixtureNode(2), process.execPath);
  let now = 1_000;
  const clock = { now: () => now };
  let kernel = new Governance(storage, clock, node);
  const send = sender(command => kernel.command('owner', command));
  const peer = sender(command => kernel.command('owner', command), 'peer');
  await activate(send);
  await activate(peer);
  await send('SetBudget', { units: 2 });
  const request = { goalId: goal.goalId, prompt: 'Reply with yes.', expectedSha256: hash('yes'), expiresAt: 120_000 };
  await send('RequestCodexText', request);
  const started = kernel.claimExecution();
  assert.equal(kernel.authorizeExecution(started, quota()), true);
  now += 1;
  await send('RequestCodexText', request);
  now += 1;
  await peer('RequestCodexText', request);
  storage.close();
  storage = await Storage.open(path);
  now += 1_000;
  kernel = new Governance(storage, clock, node);
  kernel.recover();
  assert.equal(kernel.claimExecution(), undefined);
  const payload = { dispatchId: started.dispatchId, operationId: started.operationId, evidenceDigest: hash('observed stopped'),
    finding: { kind: 'process_stopped' } };
  assert.equal((await peer('ReconcileCodexDispatch', payload, 'deny')).reason, 'unknown_codex_dispatch_not_found');
  assert.equal((await send('ReconcileCodexDispatch', { ...payload, operationId: 'unrelated' }, 'deny')).reason, 'unknown_codex_dispatch_not_found');
  await send('ReconcileCodexDispatch', payload);
  assert.equal((await send('ReconcileCodexDispatch', payload, 'deny')).reason, 'codex_capacity_not_pending');
  const old = kernel.status('owner').find(project => project.id === 'pilot').tasks.find(task => task.dispatchId === started.dispatchId);
  assert.deepEqual([old.dispatchState, old.placementState, old.reservationState], ['unknown', 'released', 'pending_reconciliation']);
  const fresh = kernel.claimExecution();
  assert.ok(fresh);
  assert.equal(fresh.projectId, started.projectId);
  assert.notEqual(fresh.operationId, started.operationId);
  assert.equal(kernel.events('owner', 0).filter(event => event.type === 'dispatch.owner_reconciled').length, 1);
});

test('startup recovers complete Codex receipts without replay and leaves missing receipts unresolved', async t => {
  for (const scenario of ['matched', 'mismatch', 'missing']) await t.test(scenario, async t => {
    const root = await mkdtemp(join(tmpdir(), 'perpetua-codex-completion-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const path = join(root, 'employee.sqlite');
    let storage = await Storage.open(path);
    t.after(() => storage.close());
    let now = 1_000;
    const clock = { now: () => now };
    const node = codexTextNode(localFixtureNode(), process.execPath);
    let kernel = new Governance(storage, clock, node);
    const send = sender(command => kernel.command('owner', command));
    await activate(send);
    await send('RequestCodexText', { goalId: goal.goalId, prompt: 'Reply with yes.', expectedSha256: hash('yes'), expiresAt: 2_000 });
    const execution = kernel.claimExecution();
    assert.equal(kernel.authorizeExecution(execution, quota()), true);
    if (scenario !== 'missing') {
      await writeFile(join(root, execution.operationId), JSON.stringify({ codexText: {
        operationId: execution.operationId, sessionId: randomUUID(), value: scenario === 'matched' ? 'yes' : 'no',
        usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1 },
      } }));
    }
    storage.close();
    storage = await Storage.open(path);
    now = 50_000;
    kernel = new Governance(storage, clock, node);
    const verifier = new FixtureVerifier(root);
    await recoverModelTextCompletions(kernel, 'other-owner', verifier);
    assert.equal(kernel.status('owner')[0].tasks[0].dispatchState, 'running');
    if (scenario === 'matched') {
      storage.db.exec(`CREATE TEMP TRIGGER interrupt_recovery BEFORE INSERT ON outbox WHEN NEW.type='codex.completion_recovered'
        BEGIN SELECT RAISE(ABORT, 'simulated recovery interruption'); END`);
      await assert.rejects(recoverModelTextCompletions(kernel, 'owner', verifier), /simulated recovery interruption/);
      assert.equal(kernel.status('owner')[0].tasks[0].reservationState, 'held');
      storage.db.exec('DROP TRIGGER interrupt_recovery');
    }
    await recoverModelTextCompletions(kernel, 'owner', verifier);
    kernel.recover();
    await recoverModelTextCompletions(kernel, 'owner', verifier);
    const project = kernel.status('owner')[0];
    const task = project.tasks[0];
    assert.deepEqual([task.state, task.dispatchState, task.reservationState, task.placementState], scenario === 'missing'
      ? ['blocked', 'unknown', 'pending_reconciliation', 'release_pending']
      : [scenario === 'matched' ? 'accepted' : 'failed', 'succeeded', 'settled', 'released']);
    assert.equal(project.outcomes.length, 0);
    const events = kernel.events('owner', 0);
    assert.equal(events.filter(event => event.type === 'dispatch.launch_committed').length, 1);
    assert.equal(events.filter(event => event.type === 'codex.turn_metered').length, scenario === 'missing' ? 0 : 1);
  });
});

test('the employee daemon sends an approved committed snapshot to Codex and rejects later artifact tampering', {
  skip: process.env.PERPETUA_RUN_CODEX_DAEMON !== '1', timeout: 60_000,
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'perpetua-codex-daemon-')));
  const repository = join(root, 'repo');
  await mkdir(repository);
  const git = (...args) => execFileSync('/Library/Developer/CommandLineTools/usr/bin/git', args, { cwd: repository, encoding: 'utf8' }).trim();
  git('init', '-q');
  const marker = randomUUID();
  await writeFile(join(repository, 'marker.txt'), marker);
  git('add', 'marker.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'synthetic marker');
  const revision = git('rev-parse', 'HEAD');
  await writeFile(join(repository, 'marker.txt'), 'uncommitted marker');
  const token = randomUUID();
  const daemon = spawn(process.execPath, ['dist/cli.js', 'employee', 'start', '0'], { stdio: ['ignore', 'pipe', 'inherit'], env: {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: root, PERPETUA_CONTROL_TOKEN: token,
    PERPETUA_EMPLOYEE_DB: join(root, 'employee.sqlite'), PERPETUA_CODEX_BIN: process.env.PERPETUA_CODEX_BIN, PERPETUA_WORKSPACE_ROOT: repository,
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
  const post = async command => (await fetch(`${url}/commands`, { method: 'POST', headers, body: JSON.stringify(command) })).json();
  const send = sender(post);
  await activate(send, repository);
  await send('GrantWechatArticleRead', { accountId: 'synthetic-wechat' });
  const current = (await (await fetch(`${url}/status`, { headers })).json()).projects.find(project => project.id === 'pilot');
  const setup = await fetch(`${url}/wechat/setup`, { method: 'POST', headers, body: JSON.stringify({
    projectId: 'pilot', expectedVersion: current.version, accountId: 'synthetic-wechat', accessToken: 'synthetic-setup-token',
  }) });
  assert.equal(setup.status, 200);
  assert.deepEqual(await setup.json(), { projectId: 'pilot', accountId: 'synthetic-wechat' });
  await send('SetBudget', { units: 3 });
  await send('RequestWorkspaceSnapshot', { goalId: goal.goalId, revision, files: [{ path: 'marker.txt', sha256: hash(marker) }], expiresAt: Date.now() + 30_000 });
  let verified;
  for (let i = 0; i < 50 && !verified; i++) {
    const { events } = await (await fetch(`${url}/events`, { headers })).json();
    verified = events.find(event => event.type === 'workspace.snapshot_verified');
    if (!verified) await delay(200);
  }
  assert.ok(verified, 'snapshot did not pass independent verification');
  const { artifactRef, evidenceDigest } = verified.payload;
  const request = { goalId: goal.goalId, prompt: 'Return exactly the contents of marker.txt from the attached JSON. Output just its text.',
    expectedSha256: hash(marker), snapshot: { artifactRef, evidenceDigest }, expiresAt: Date.now() + 45_000 };
  assert.equal((await send('RequestCodexText', { ...request, snapshot: { artifactRef, evidenceDigest: hash('wrong') } }, 'deny')).reason, 'codex_snapshot_unverified');
  const peer = sender(post, 'second-project');
  await activate(peer, repository);
  assert.equal((await peer('RequestCodexText', request, 'deny')).reason, 'codex_snapshot_unverified');
  await send('RequestCodexText', request);
  for (;;) {
    const { projects } = await (await fetch(`${url}/status`, { headers })).json();
    const project = projects.find(item => item.id === 'pilot');
    const task = project.tasks.find(item => item.operationId !== artifactRef);
    if (['failed', 'blocked', 'cancelled'].includes(task?.state)) assert.fail(`Codex verification ended as ${task.state}`);
    if (task?.state === 'accepted') {
      assert.equal(task.reservationState, 'settled');
      assert.equal(task.placementState, 'released');
      assert.equal(project.outcomes.length, 0);
      const { events } = await (await fetch(`${url}/events`, { headers })).json();
      const admission = events.find(event => event.type === 'codex.quota_checked');
      assert.equal(admission.payload.status, 'available');
      assert.equal(admission.payload.ceilingPercent, 95);
      const launch = events.find(event => event.type === 'dispatch.launch_committed' && event.payload.operationId === task.operationId);
      assert.ok(events.indexOf(admission) < events.indexOf(launch));
      assert.deepEqual(launch.payload.snapshot, request.snapshot);
      const receipt = events.find(event => event.type === 'codex.turn_metered');
      assert.equal(receipt.payload.artifactRef, task.operationId);
      assert.ok(receipt.payload.usage.input_tokens > 0);
      const bill = { sourceId: 'synthetic-codex-account', receiptId: 'synthetic-item', revision: 1, kind: 'direct_cost',
        currency: 'USD', occurredAt: Date.now(), evidenceDigest: hash('synthetic invoice'), reading: { quality: 'known', amountMinor: 7 },
        codexUsage: { operationId: task.operationId, evidenceDigest: receipt.payload.evidenceDigest } };
      await send('RecordFinanceReceipt', bill);
      assert.equal((await send('RecordFinanceReceipt', bill)).reason, 'finance_receipt_already_recorded');
      const { receipts } = await (await fetch(`${url}/finance`, { headers })).json();
      assert.deepEqual(receipts.map(item => [item.amountMinor, item.codexUsage]), [[7, bill.codexUsage]]);
      break;
    }
    await delay(200);
  }
  await writeFile(join(root, 'employee-artifacts', artifactRef), '{}');
  await send('RequestCodexText', request);
  for (let i = 0; i < 40; i++) {
    const { events } = await (await fetch(`${url}/events`, { headers })).json();
    if (events.some(event => event.type === 'dispatch.cancelled' && event.payload.reason === 'codex_snapshot_unavailable')) {
      assert.equal(events.filter(event => event.type === 'dispatch.launch_committed' && event.payload.snapshot).length, 1);
      return;
    }
    await delay(200);
  }
  assert.fail('tampered snapshot dispatch did not cancel');
});

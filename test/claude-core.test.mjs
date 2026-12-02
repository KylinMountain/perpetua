import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { claudeTextArgs, claudeTextReceipt } from '../dist/core/claude-text.js';
import { codexTextNode, modelTextNode, verifyCodexText } from '../dist/core/codex-text.js';
import { Governance } from '../dist/core/governance.js';
import { localFixtureNode } from '../dist/core/local-placement.js';
import { Storage } from '../dist/core/storage.js';
import { FixtureVerifier } from '../dist/core/runtime.js';

const hash = text => createHash('sha256').update(text).digest('hex');
const goal = { goalId: 'inspect', title: 'Inspect', baseline: 'Pending', target: 'Verified',
  criteria: { kind: 'fixtureValue', expected: 'finished' }, reviewIntervalMs: 60_000 };
const claudeNode = node => modelTextNode(node, 'claudeText', claudeTextArgs, process.execPath);

function sender(call, projectId = 'pilot') {
  let serial = 0;
  let version;
  return async (type, payload, expected = 'allow') => {
    const decision = await call({ type, payload, version: 1, commandId: `claude-test-${projectId}-${++serial}`, projectId,
      ...(version ? { expectedVersion: version } : {}) });
    assert.equal(decision.verdict, expected, decision.reason);
    version = decision.entityVersion;
    return decision;
  };
}

async function activate(send, units = 1) {
  await send('CreateProject', { title: 'Pilot', workspace: '/synthetic-workspace' });
  await send('ActivateCharter', { purpose: 'Verify a provider turn', reportIntervalMs: 60_000 });
  await send('SetGoal', goal);
  await send('SetBudget', { units });
}

const output = (overrides = {}) => JSON.stringify({
  type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: ' yes ', session_id: randomUUID(),
  usage: { input_tokens: 80, output_tokens: 12, cache_read_input_tokens: 15, cache_creation_input_tokens: 5 },
  permission_denials: [], total_cost_usd: 0.001, ...overrides,
});

test('Claude receipts count cached input, bind the operation and reject errors, extra turns and denied tools', () => {
  const proof = claudeTextReceipt(output(), 'operation');
  const usage = { input_tokens: 100, cached_input_tokens: 15, output_tokens: 12 };
  assert.deepEqual(verifyCodexText(proof, 'operation', hash('yes')), { matches: true, usage });
  assert.deepEqual(verifyCodexText(proof, 'operation', hash('no')), { matches: false, usage });
  assert.equal(verifyCodexText(proof, 'unrelated-operation', hash('yes')), undefined);
  assert.equal(claudeTextReceipt(output({ is_error: true, subtype: 'error_during_execution' }), 'operation'), undefined);
  assert.equal(claudeTextReceipt(output({ num_turns: 2 }), 'operation'), undefined);
  assert.equal(claudeTextReceipt(output({ permission_denials: [{ tool_name: 'Bash' }] }), 'operation'), undefined);
  assert.equal(claudeTextReceipt(output({ usage: { input_tokens: 0, output_tokens: 0 } }), 'operation'), undefined);
});

test('Claude starts only with its own capability and runs beside a busy Codex turn without a Codex quota', async t => {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const clock = { now: () => 1_000 };
  const local = localFixtureNode(2);
  let kernel = new Governance(storage, clock, codexTextNode(local, process.execPath));
  const send = sender(command => kernel.command('owner', command));
  const peer = sender(command => kernel.command('owner', command), 'peer');
  await activate(send);
  await activate(peer);
  const payload = { goalId: goal.goalId, prompt: 'Reply with yes.', expectedSha256: hash('yes'), expiresAt: 2_000 };
  assert.equal((await send('RequestClaudeText', payload, 'deny')).reason, 'claude_text_unavailable');
  kernel = new Governance(storage, clock, claudeNode(codexTextNode(local, process.execPath)));
  await send('RequestCodexText', payload);
  await peer('RequestClaudeText', payload);
  const claimed = [kernel.claimExecution(), kernel.claimExecution()];
  const codex = claimed.find(execution => execution?.codexText);
  const claude = claimed.find(execution => execution?.claudeText);
  assert.equal(codex.projectId, 'pilot');
  assert.equal(claude.projectId, 'peer');
  assert.equal(claude.codexText, undefined);
  assert.equal(kernel.authorizeExecution(codex, { observedAt: 1_000, windows: [{ usedPercent: 10, resetsAt: 60 }] }), true);
  assert.equal(kernel.authorizeExecution({ ...claude, claudeText: undefined, codexText: true }), false);
  assert.equal(kernel.authorizeExecution(claude), true);
  assert.equal(kernel.events('owner', 0).filter(event => event.type === 'codex.quota_checked').length, 1);
  assert.equal(kernel.modelTextExecutionMayContinue(claude), true);
  await peer('RevokeLocalNode', {});
  assert.equal(kernel.modelTextExecutionMayContinue(claude), false);
  assert.equal(kernel.modelTextExecutionMayContinue(codex), true);
});

test('a Claude cost line links to its metered turn', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perpetua-claude-finance-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storage = await Storage.open(join(root, 'employee.sqlite'));
  t.after(() => storage.close());
  const kernel = new Governance(storage, { now: () => 1_000 }, claudeNode(localFixtureNode()));
  const send = sender(command => kernel.command('owner', command));
  await activate(send);
  await send('RequestClaudeText', { goalId: goal.goalId, prompt: 'Reply with yes.', expectedSha256: hash('yes'), expiresAt: 2_000 });
  const execution = kernel.claimExecution();
  assert.equal(kernel.authorizeExecution(execution), true);
  await writeFile(join(root, execution.operationId), JSON.stringify({ claudeText: claudeTextReceipt(output(), execution.operationId) }));
  assert.equal(kernel.submitExecution(execution, { state: 'succeeded', used: 1, artifactRef: execution.operationId }), true);
  const verification = kernel.nextVerification();
  const result = await new FixtureVerifier(root).verify(verification);
  assert.equal(result.verdict, 'accepted');
  assert.equal(kernel.submitVerification(verification, result), true);
  const events = kernel.events('owner', 0);
  assert.equal(events.some(event => event.type === 'codex.turn_metered'), false);
  const metered = events.find(event => event.type === 'claude.turn_metered');
  assert.deepEqual(metered.payload.usage, { input_tokens: 100, cached_input_tokens: 15, output_tokens: 12 });
  const link = { operationId: execution.operationId, evidenceDigest: metered.payload.evidenceDigest };
  await send('RecordFinanceReceipt', { sourceId: 'synthetic-anthropic-account', receiptId: 'invoice-line-1', revision: 1,
    kind: 'direct_cost', currency: 'USD', occurredAt: 1_000, evidenceDigest: hash('billing evidence'),
    reading: { quality: 'known', amountMinor: 1 }, codexUsage: link });
  assert.deepEqual(kernel.finance('owner', 0).map(row => row.codexUsage), [link]);
});

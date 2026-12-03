import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { Storage } from '../dist/core/storage.js';

test('ambiguous Owner messages wait for clarification and exact approval remains atomic and version-bound', async t => {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  let now = 1_000;
  const kernel = new Governance(storage, { now: () => now });
  for (const [ownerId, projectId] of [['owner', 'garden'], ['owner', 'studio'], ['another-owner', 'foreign']]) {
    assert.equal(kernel.command(ownerId, { version: 1, commandId: `create-${projectId}`, projectId,
      type: 'CreateProject', payload: { title: projectId, workspace: '/fixture' } }).verdict, 'allow');
    assert.equal(kernel.command(ownerId, { version: 1, commandId: `activate-${projectId}`, projectId,
      type: 'ActivateCharter', expectedVersion: 1, payload: { purpose: 'No guessing', reportIntervalMs: 5_000 } }).verdict, 'allow');
  }
  const server = controlServer(kernel, { ownerId: 'owner', token: 'conversation-only-fixture' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(done => server.close(done)));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  const headers = { Authorization: 'Bearer conversation-only-fixture', 'Content-Type': 'application/json' };
  const view = await fetch(base.replace('/v1', '/'));
  assert.equal(view.status, 200);
  assert.match(view.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const page = await view.text();
  assert.match(page, /<script type="module" src="\/owner\.js">/);
  assert.match(page, /id="secretary-form"/);
  assert.match(page, /id="approval" aria-labelledby="approval-title"/);
  for (const route of ['secretary', 'dev', 'ops', 'lab', 'settings']) {
    assert.ok(page.includes('href="#/' + route + '"'));
    assert.ok(page.includes('id="' + route + '"'));
  }
  const browserScript = await (await fetch(base.replace('/v1', '/owner.js'))).text();
  assert.doesNotThrow(() => new Script(browserScript));
  assert.equal((await fetch(base + '/inbox')).status, 401);
  const post = async (route, data, expected = 200, requestHeaders = headers) => {
    const response = await fetch(base + route, { method: 'POST', headers: requestHeaders, body: JSON.stringify(data) });
    const body = await response.json();
    assert.equal(response.status, expected, JSON.stringify(body));
    return body;
  };
  const message = (messageId, projectCandidates, intent, extra = {}) => ({ messageId, threadId: 'planning', projectCandidates,
    text: 'Hold it. Private text that is not forwarded.', intent, ...extra });
  const before = kernel.status('owner');
  const events = kernel.events('owner', 0);
  const activeDecisions = kernel.audit('owner', 0);
  const ambiguous = message('one', ['studio', 'garden'], { type: 'PauseProject' }, { attachmentDigests: ['a'.repeat(64)] });
  await post('/owner-messages', ambiguous, 401, { 'Content-Type': 'application/json' });
  const received = await post('/owner-messages', ambiguous, 202);
  assert.equal(received.message.state, 'needs_clarification');
  assert.equal(received.message.clarificationReason, 'select_one_project');
  assert.equal(received.message.proposal, null);
  assert.equal((await post('/owner-messages', { ...ambiguous, projectCandidates: ['garden', 'studio'] })).status, 'duplicate');
  await post('/owner-messages', { ...ambiguous, text: 'Changed' }, 409);
  await post('/owner-messages/confirm', { messageId: 'one', proposalDigest: 'a'.repeat(64) }, 409);
  assert.equal((await post('/owner-messages', message('missing-action', ['garden']), 202)).message.clarificationReason, 'action_unspecified');
  assert.equal((await post('/owner-messages', message('foreign-scope', ['foreign'], { type: 'PauseProject' }), 202)).message.clarificationReason,
    'project_unavailable');
  await post('/owner-messages', message('wrong-thread', ['garden'], { type: 'PauseProject' }, { threadId: 'other', clarifiesMessageId: 'one' }), 409);
  const ready = (await post('/owner-messages', message('clarified', ['garden'], { type: 'PauseProject' }, { clarifiesMessageId: 'one' }), 202)).message;
  assert.equal(ready.state, 'awaiting_confirmation');
  assert.equal(ready.proposal.expectedVersion, before[0].version);
  assert.equal(kernel.ownerMessages('owner', 0)[0].supersededBy, 'clarified');
  assert.deepEqual(kernel.ownerMessages('another-owner', 0), []);
  assert.deepEqual(kernel.inbox('owner').pendingOwnerMessages.map(row => row.messageId), ['missing-action', 'foreign-scope', 'clarified']);
  assert.deepEqual(kernel.status('owner'), before);
  assert.deepEqual(kernel.events('owner', 0), events);
  assert.deepEqual(kernel.audit('owner', 0), activeDecisions);
  assert.ok(!JSON.stringify(storage.db.prepare('SELECT * FROM owner_messages').all()).includes('Private text'));
  await post('/owner-messages/confirm', { messageId: ready.messageId, proposalDigest: 'b'.repeat(64) }, 409);
  const approval = { messageId: ready.messageId, proposalDigest: ready.proposalDigest };
  assert.equal(kernel.confirmOwnerMessage('another-owner', approval).status, 'denied');
  storage.db.exec(`CREATE TEMP TRIGGER fail_confirmation BEFORE UPDATE OF decision_id ON owner_messages
    BEGIN SELECT RAISE(ABORT, 'confirmation failure'); END`);
  assert.throws(() => kernel.confirmOwnerMessage('owner', approval), /confirmation failure/);
  assert.deepEqual(kernel.status('owner'), before);
  assert.equal(kernel.audit('owner', 0).length, activeDecisions.length);
  storage.db.exec('DROP TRIGGER fail_confirmation');
  const confirmed = await post('/owner-messages/confirm', approval);
  assert.equal(confirmed.decision.verdict, 'allow');
  assert.deepEqual(await post('/owner-messages/confirm', approval), confirmed);
  assert.equal(kernel.status('owner')[0].state, 'paused');
  assert.equal(kernel.status('owner')[1].state, 'active');

  const stale = (await post('/owner-messages', message('stale', ['studio'], { type: 'SetBudget', units: 30 }), 202)).message;
  assert.equal(kernel.command('owner', { version: 1, commandId: 'fresh-budget', projectId: 'studio', expectedVersion: 2,
    type: 'SetBudget', payload: { units: 2 } }).verdict, 'allow');
  const refused = await post('/owner-messages/confirm', { messageId: stale.messageId, proposalDigest: stale.proposalDigest });
  assert.equal(refused.decision.reason, 'version_conflict');
  assert.equal(kernel.status('owner')[1].budgetUnits, 2);
  const expiring = (await post('/owner-messages', message('expired', ['studio'], { type: 'PauseProject' }), 202)).message;
  now = expiring.expiresAt;
  await post('/owner-messages/confirm', { messageId: expiring.messageId, proposalDigest: expiring.proposalDigest }, 409);
  assert.equal(kernel.status('owner')[1].state, 'active');
  const feed = await (await fetch(`${base}/owner-messages?after=${received.message.sequence}`, { headers })).json();
  assert.equal(feed.messages.at(-1).state, 'expired');
  kernel.recordOwnerMessage('another-owner', message('foreign-only', ['foreign'], { type: 'PauseProject' }));
  const selected = await (await fetch(base + '/owner-messages?ids=clarified,expired,foreign-only', { headers })).json();
  assert.deepEqual(selected.messages.map(item => [item.messageId, item.state]), [['clarified', 'confirmed'], ['expired', 'expired']]);
  assert.equal((await fetch(base + '/owner-messages?ids=invalid%20id', { headers })).status, 400);
  for (let index = 0; index < 101; index++) {
    kernel.recordOwnerMessage('owner', message('history-' + index, ['studio'], { type: 'PauseProject' }));
  }
  const recent = await (await fetch(base + '/owner-messages?recent=1', { headers })).json();
  assert.equal(recent.messages.length, 100);
  assert.equal(recent.messages[0].messageId, 'history-1');
  assert.equal(recent.messages.at(-1).messageId, 'history-100');
  const next = await (await fetch(base + '/owner-messages?after=' + recent.messages.at(-1).sequence, { headers })).json();
  assert.deepEqual(next.messages, []);
});

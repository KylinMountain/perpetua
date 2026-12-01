import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { Storage } from '../dist/core/storage.js';

test('feedback is deduplicated, sanitized and triaged without creating work', async t => {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  let now = 1_000;
  const kernel = new Governance(storage, { now: () => now });
  let serial = 0;
  const command = (projectId, type, payload, ownerId = 'owner') => {
    const project = kernel.status(ownerId).find(item => item.id === projectId);
    return kernel.command(ownerId, { version: 1, commandId: `feedback-${++serial}`, projectId, type, payload,
      ...(project && { expectedVersion: project.version }) });
  };
  for (const [project, owner] of [['garden', 'owner'], ['studio', 'owner'], ['garden', 'another-owner']]) {
    assert.equal(command(project, 'CreateProject', { title: project, workspace: '/fixture' }, owner).verdict, 'allow');
    assert.equal(command(project, 'ActivateCharter', { purpose: 'Review support cases', reportIntervalMs: 1_000 }, owner).verdict, 'allow');
  }
  const first = { feedbackId: 'case', sourceId: 'support-export', externalRefDigest: 'a'.repeat(64), evidenceDigest: 'b'.repeat(64),
    observedAt: now, topic: 'feature_request', summary: 'Add sorting; alice@example.com 电话13900139000 192.0.2.55 ' +
      'Bearer sampleCredential and https://example.test/private?token=unpublished' };
  const record = (input, scope = 'garden', owner = 'owner') => command(scope, 'RecordCustomerFeedback', input, owner);
  const review = (feedbackId, revision, disposition, reason = 'Reviewed support input', scope = 'garden') =>
    command(scope, 'ReviewCustomerFeedback', { feedbackId, revision, disposition, reason });
  const before = kernel.status('owner')[0];
  storage.db.exec(`CREATE TEMP TRIGGER fail_feedback_audit BEFORE INSERT ON outbox WHEN NEW.type='feedback.captured'
    BEGIN SELECT RAISE(ABORT, 'audit failure'); END`);
  assert.throws(() => record(first), /audit failure/);
  assert.deepEqual(kernel.feedback('owner', 0), []);
  storage.db.exec('DROP TRIGGER fail_feedback_audit');
  assert.equal(record(first).reason, 'feedback_captured');
  assert.equal(record({ ...first, feedbackId: 'reimport' }).reason, 'feedback_already_recorded');
  assert.equal(record(first, 'studio').reason, 'feedback_receipt_conflict');
  assert.equal(record({ ...first, summary: 'Changed meaning' }).reason, 'feedback_receipt_conflict');
  assert.equal(record({ ...first, summary: 'Separate', feedbackId: 'private' }, 'garden', 'another-owner').verdict, 'allow');
  assert.equal(review('case', 1, 'candidate', undefined, 'studio').reason, 'feedback_not_found');
  assert.equal(review('case', 3, 'parked').reason, 'feedback_review_version_conflict');
  assert.equal(review('case', 1, 'parked', 'Contact alice@example.com later').verdict, 'allow');
  assert.equal(review('case', 2, 'candidate').verdict, 'allow');
  assert.equal(review('case', 3, 'dismissed').reason, 'feedback_review_is_terminal');

  const elevated = ['refund', 'complaint', 'external_commitment'];
  for (const [index, topic] of elevated.entries()) {
    assert.equal(record({ ...first, topic, feedbackId: topic, externalRefDigest: String(index + 1).repeat(64),
      summary: `Customer ${topic}` }).verdict, 'allow');
    assert.equal(review(topic, 1, 'candidate').reason, 'feedback_topic_requires_support_review');
  }
  assert.deepEqual(kernel.inbox('owner').pendingSupportReviews.map(item => item.topic), elevated);
  assert.equal(review('refund', 1, 'parked').verdict, 'allow');
  assert.deepEqual(kernel.inbox('owner').pendingSupportReviews.map(item => item.topic), ['complaint', 'external_commitment']);
  assert.deepEqual(kernel.inbox('another-owner').pendingSupportReviews, []);
  assert.equal(kernel.feedback('owner', 0)[0].state, 'candidate');
  const persisted = JSON.stringify({ feedback: storage.db.prepare('SELECT * FROM customer_feedback').all(),
    reviews: storage.db.prepare('SELECT * FROM customer_feedback_reviews').all(), events: kernel.events('owner', 0) });
  for (const raw of ['alice@example.com', '13900139000', '192.0.2.55', 'sampleCredential', 'unpublished']) assert.ok(!persisted.includes(raw), raw);
  assert.ok(kernel.feedback('owner', 0)[0].summary.includes('Add sorting'));
  const after = kernel.status('owner')[0];
  assert.equal(after.version, before.version);
  assert.deepEqual(after.wake, before.wake);
  assert.deepEqual(after.tasks, []);
  assert.equal(after.committedUnits, 0);
  assert.deepEqual(kernel.ideas('owner'), []);
  assert.equal(kernel.claimExecution(), undefined);
  now = 2_000;
  while (kernel.produceDueBrief()) { /* Drain due brief snapshots. */ }
  assert.deepEqual(kernel.briefs('owner', 0).find(row => row.projectId === 'garden').snapshot.pendingSupportReviews.map(item => item.topic),
    ['complaint', 'external_commitment']);

  const server = controlServer(kernel, { ownerId: 'owner', token: 'local-feedback-test' });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(done => server.close(done)));
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/v1/feedback`;
  assert.equal((await fetch(url)).status, 401);
  const headers = { Authorization: 'Bearer local-feedback-test' };
  const response = await (await fetch(url, { headers })).json();
  assert.equal(response.feedback.length, 4);
  assert.ok(response.feedback.every(item => item.id !== 'private'));
  const subsequent = await (await fetch(`${url}?after=${response.feedback[0].sequence}`, { headers })).json();
  assert.deepEqual(subsequent.feedback, response.feedback.slice(1));
});

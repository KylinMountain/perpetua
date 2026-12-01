import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { Storage } from '../dist/core/storage.js';

test('financial receipts remain immutable and revisions replace amounts in currency-separated briefs', async t => {
  const db = await Storage.open(':memory:');
  t.after(() => db.close());
  let now = 1_000;
  const kernel = new Governance(db, { now: () => now });
  let serial = 0;
  function send(type, payload, projectId = 'garden', ownerId = 'owner') {
    const project = kernel.status(ownerId).find(item => item.id === projectId);
    return kernel.command(ownerId, { type, payload, projectId, commandId: `finance-${++serial}`, version: 1,
      ...(project && { expectedVersion: project.version }) });
  }
  for (const [project, owner] of [['garden', 'owner'], ['studio', 'owner'], ['separate', 'other-owner']]) {
    assert.equal(send('CreateProject', { title: project, workspace: '/fixture' }, project, owner).verdict, 'allow');
    assert.equal(send('ActivateCharter', { purpose: 'Track recorded receipts', reportIntervalMs: 1000 }, project, owner).verdict, 'allow');
  }
  const receipt = { sourceId: 'fixture-ledger', receiptId: 'expense', revision: 1, currency: 'USD', occurredAt: now,
    kind: 'direct_cost', evidenceDigest: 'a'.repeat(64), reading: { quality: 'unknown' } };
  const record = (input, projectId, ownerId) => send('RecordFinanceReceipt', input, projectId, ownerId);
  const known = amountMinor => ({ quality: 'known', amountMinor });
  db.db.exec(`CREATE TEMP TRIGGER fail_finance_event BEFORE INSERT ON outbox WHEN NEW.type='finance.receipt_recorded'
    BEGIN SELECT RAISE(ABORT, 'audit failure'); END`);
  assert.throws(() => record(receipt), /audit failure/);
  assert.deepEqual(kernel.finance('owner', 0), []);
  db.db.exec('DROP TRIGGER fail_finance_event');
  assert.equal(record(receipt).reason, 'finance_receipt_recorded');
  assert.equal(record(receipt).reason, 'finance_receipt_already_recorded');
  assert.equal(record(receipt, 'studio').reason, 'finance_receipt_scope_conflict');
  assert.equal(record(receipt, 'separate', 'other-owner').verdict, 'allow');
  assert.equal(record({ ...receipt, reading: known(1) }).reason, 'finance_receipt_revision_conflict');
  assert.equal(record({ ...receipt, revision: 3 }).reason, 'finance_receipt_revision_gap');
  assert.equal(record({ ...receipt, receiptId: 'income-1', kind: 'income', reading: known(Number.MAX_SAFE_INTEGER) }).verdict, 'allow');
  assert.equal(record({ ...receipt, receiptId: 'income-2', kind: 'income', reading: known(Number.MAX_SAFE_INTEGER) }).verdict, 'allow');
  assert.equal(record({ ...receipt, receiptId: 'eu', currency: 'EUR', reading: known(13) }).verdict, 'allow');
  assert.equal(record({ ...receipt, receiptId: 'refund', kind: 'cost_refund', reading: known(2) }).verdict, 'allow');
  now = 2_000;
  while (kernel.produceDueBrief()) { /* Drain due projects at this timestamp. */ }
  const before = kernel.briefs('owner', 0).find(brief => brief.projectId === 'garden');
  assert.equal(before.snapshot.finance[1].unknownReceipts, 1);
  assert.equal(before.snapshot.finance[1].incomeMinor, '18014398509481982');
  assert.equal(record({ ...receipt, revision: 2, reading: known(7), evidenceDigest: 'b'.repeat(64) }).verdict, 'allow');
  now = 3_000;
  while (kernel.produceDueBrief()) { /* Drain due projects at this timestamp. */ }
  const garden = kernel.briefs('owner', 0).filter(brief => brief.projectId === 'garden');
  assert.deepEqual(garden[0], before);
  assert.deepEqual(garden[1].snapshot.finance.map(item => [item.currency, item.knownNetMinor, item.unknownReceipts]),
    [['EUR', '-13', 0], ['USD', '18014398509481977', 0]]);
  assert.throws(() => db.db.exec('UPDATE finance_receipts SET amount_minor=0'), /immutable/);

  const server = controlServer(kernel, { ownerId: 'owner', token: 'loopback-finance' });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(done => server.close(done)));
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/v1/finance`;
  assert.equal((await fetch(url)).status, 401);
  const headers = { Authorization: 'Bearer loopback-finance' };
  const response = await (await fetch(url, { headers })).json();
  assert.equal(response.receipts.length, 6);
  assert.deepEqual(response.receipts.filter(row => row.receiptId === 'expense').map(row => row.quality), ['unknown', 'known']);
  assert.deepEqual((await (await fetch(`${url}?after=${response.receipts.at(-2).sequence}`, { headers })).json()).receipts,
    [response.receipts.at(-1)]);
});

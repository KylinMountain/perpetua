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

test('shared bill revisions allocate only to eligible projects and preserve unallocated balances', async t => {
  const db = await Storage.open(':memory:');
  t.after(() => db.close());
  let now = 1_000;
  const kernel = new Governance(db, { now: () => now });
  let serial = 0;
  const send = (projectId, type, payload, ownerId = 'owner') => {
    const project = kernel.status(ownerId).find(item => item.id === projectId);
    return kernel.command(ownerId, { type, payload, projectId, commandId: `shared-${++serial}`, version: 1,
      ...(project && { expectedVersion: project.version }) });
  };
  for (const [project, owner] of [['garden', 'owner'], ['studio', 'owner'], ['outside', 'another-owner']]) {
    assert.equal(send(project, 'CreateProject', { title: project, workspace: '/fixture' }, owner).verdict, 'allow');
    assert.equal(send(project, 'ActivateCharter', { purpose: 'Track a shared subscription', reportIntervalMs: 1_000 }, owner).verdict, 'allow');
  }
  const bill = { sourceId: 'supplier', receiptId: 'subscription', revision: 1, currency: 'USD', occurredAt: now,
    evidenceDigest: 'a'.repeat(64), reading: { quality: 'known', amountMinor: 100 },
    allocations: [{ projectId: 'garden', amountMinor: 40 }, { projectId: 'studio', amountMinor: 35 }] };
  const record = (payload, project = 'garden') => send(project, 'RecordSharedFinanceReceipt', payload);
  assert.equal(record({ ...bill, allocations: [{ projectId: 'outside', amountMinor: 50 }] }).reason, 'finance_allocation_project_unavailable');
  assert.equal(record({ ...bill, allocations: [{ projectId: 'garden', amountMinor: 101 }] }).reason, 'finance_allocation_exceeds_known_amount');
  assert.equal(record({ ...bill, allocations: [bill.allocations[0], bill.allocations[0]] }).reason, 'finance_allocation_project_repeated');
  assert.equal(record({ ...bill, reading: { quality: 'unknown' } }).reason, 'finance_allocation_exceeds_known_amount');
  assert.equal(record(bill).verdict, 'allow');
  assert.equal(record({ ...bill, allocations: [...bill.allocations].reverse() }).reason, 'finance_receipt_already_recorded');
  assert.equal(record(bill, 'studio').reason, 'finance_receipt_scope_conflict');
  const { allocations: unused, ...direct } = bill;
  assert.equal(send('garden', 'RecordFinanceReceipt', { ...direct, kind: 'direct_cost' }).reason, 'finance_receipt_scope_conflict');
  assert.deepEqual(kernel.status('owner').map(project => project.finance[0]?.allocatedCostMinor), ['40', '35']);
  assert.deepEqual(kernel.status('owner').map(project => project.finance[0]?.directCostMinor), ['0', '0']);
  assert.deepEqual(kernel.sharedFinance('owner'), [
    { currency: 'USD', knownCostMinor: '100', allocatedMinor: '75', unallocatedMinor: '25', unknownReceipts: 0 },
  ]);
  assert.deepEqual(kernel.sharedFinance('another-owner'), []);
  now = 2_000;
  while (kernel.produceDueBrief()) { /* Close report windows. */ }
  const priorStudio = kernel.briefs('owner', 0).find(item => item.projectId === 'studio');
  const correction = { ...bill, revision: 2, reading: { quality: 'known', amountMinor: 95 },
    allocations: [{ projectId: 'garden', amountMinor: 80 }], evidenceDigest: 'b'.repeat(64) };
  db.db.exec(`CREATE TEMP TRIGGER fail_removed_project_audit BEFORE INSERT ON outbox
    WHEN NEW.project_id='studio' AND NEW.type='finance.receipt_recorded'
    BEGIN SELECT RAISE(ABORT, 'audit failure'); END`);
  assert.throws(() => record(correction), /audit failure/);
  assert.equal(kernel.finance('owner', 0).length, 1);
  assert.equal(kernel.status('owner')[1].finance[0].allocatedCostMinor, '35');
  db.db.exec('DROP TRIGGER fail_removed_project_audit');
  assert.equal(record(correction).verdict, 'allow');
  assert.equal(kernel.status('owner')[0].finance[0].knownNetMinor, '-80');
  assert.deepEqual(kernel.status('owner')[1].finance, []);
  assert.equal(kernel.sharedFinance('owner')[0].unallocatedMinor, '15');
  const receipts = kernel.finance('owner', 0);
  assert.deepEqual(receipts.map(row => row.allocations.map(item => item.amountMinor)), [[40, 35], [80]]);
  assert.throws(() => db.db.prepare('INSERT INTO finance_allocations VALUES (?,?,?,?)')
    .run(receipts[1].sequence, 'owner', 'studio', 5), /allocation exceeds/);
  assert.equal(kernel.events('owner', 0).filter(event => event.type === 'finance.receipt_recorded' && event.projectId === 'studio').length, 2);
  assert.equal(record({ ...bill, receiptId: 'unknown', reading: { quality: 'unknown' }, allocations: [] }).verdict, 'allow');
  assert.equal(kernel.sharedFinance('owner')[0].unknownReceipts, 1);
  now = 3_000;
  while (kernel.produceDueBrief()) { /* Close report windows. */ }
  const studio = kernel.briefs('owner', 0).filter(item => item.projectId === 'studio');
  assert.deepEqual(studio[0], priorStudio);
  assert.deepEqual(studio[1].snapshot.finance, []);
});

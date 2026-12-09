import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { EngineeringDelivery } from '../dist/business/engineering/engineering-delivery.js';
import { Governance } from '../dist/core/governance.js';
import { Runtime } from '../dist/core/runtime.js';
import { SecretaryAgent } from '../dist/core/secretary-agent.js';
import { Storage } from '../dist/core/storage.js';

const at = (day, hour, minute = 0) => Date.UTC(2026, 11, day, hour, minute);
const charter = { purpose: 'Check department governance', reportIntervalMs: 60_000 };
const options = [
  { id: 'deliver', label: '交付修复', cost: '约一天', consequence: '修复已知问题' },
  { id: 'hold', label: '先调研', cost: '约半天', consequence: '收集复现条件' },
];

function owner(kernel, ownerId, projectId) {
  return (type, payload) => {
    const current = kernel.status(ownerId, projectId)[0];
    return kernel.command(ownerId, { version: 1, commandId: randomUUID(), type, projectId,
      ...(current ? { expectedVersion: current.version } : {}), payload });
  };
}

function configure(command, extra = {}) {
  return command('ConfigureOwnerAttention', { intervalMs: 60_000, timeZone: 'UTC', dailyLimit: 1, maxDecisionsPerDigest: 5,
    secretary: { morningMinute: 510, eveningMinute: 1260 }, ...extra });
}

test('department reports deduplicate, supersede decisions, and use authenticated project commands', async t => {
  const db = await Storage.open(':memory:');
  t.after(() => db.close());
  let now = at(2, 7);
  const kernel = new Governance(db, { now: () => now });
  const command = owner(kernel, 'owner', 'garden');
  assert.equal(command('CreateProject', { title: 'Garden', workspace: '/fixture' }).verdict, 'allow');
  assert.equal(command('ActivateCharter', charter).verdict, 'allow');
  assert.equal(configure(command, { dailyLimit: 3 }).verdict, 'allow');
  assert.equal(owner(kernel, 'another', 'foreign')('CreateProject', { title: 'Foreign', workspace: '/fixture' }).verdict, 'allow');
  const report = { projectId: 'garden', reportId: 'first', causationId: 'cycle1', department: 'engineering',
    factKey: 'direction', createdAt: now, kind: 'decision', urgency: 'now', summary: '选择下一步', evidenceRefs: ['check1'],
    decision: { options, recommendedOptionId: 'deliver', expiresAt: at(2, 9), safeDefault: 'defer' } };
  assert.deepEqual(kernel.reportFromDepartment('owner', report), { status: 'recorded', reportId: 'first' });
  assert.deepEqual(kernel.reportFromDepartment('owner', report), { status: 'duplicate', reportId: 'first' });
  assert.equal(kernel.reportFromDepartment('owner', { ...report, summary: '其他内容' }).reason, 'report_identity_conflict');
  assert.equal(kernel.reportFromDepartment('another', report).reason, 'project_not_found');
  now += 1;
  const duplicate = { ...report, reportId: 'copy', causationId: 'cycle2', createdAt: now,
    decision: { ...report.decision, expiresAt: at(2, 10) } };
  assert.deepEqual(kernel.reportFromDepartment('owner', duplicate), { status: 'duplicate', reportId: 'first' });
  assert.equal(kernel.departmentReports('owner', 0).length, 1);
  assert.equal(kernel.secretaryFeed('owner', 0).pendingCount, 1);

  now += 1;
  const updated = { ...report, reportId: 'second', causationId: 'cycle3', createdAt: now, summary: '有新证据',
    evidenceRefs: ['check2'] };
  assert.equal(kernel.reportFromDepartment('owner', updated).status, 'recorded');
  assert.equal(kernel.reportFromDepartment('owner', duplicate).reportId, 'first');
  assert.equal(kernel.reportFromDepartment('owner', { ...report, reportId: 'late', summary: '延迟旧证据' }).reason, 'stale_report');
  assert.equal(kernel.reportFromDepartment('owner', { ...updated, reportId: 'wrong', department: 'lab' }).reason, 'department_mismatch');
  const server = controlServer(kernel, { ownerId: 'owner', token: 'secretary-test' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/v1';
  const headers = { Authorization: 'Bearer secretary-test', 'Content-Type': 'application/json' };
  const read = async path => (await fetch(base + path, { headers })).json();
  const post = (path, body, auth = headers) => fetch(base + path, { method: 'POST', headers: auth, body: JSON.stringify(body) });
  assert.equal((await fetch(base + '/secretary/feed')).status, 401);
  assert.equal((await post('/department-reports', report)).status, 404);
  assert.deepEqual((await read('/department-reports')).reports.map(item => item.state), ['superseded', 'open']);
  assert.equal(kernel.reportFromDepartment('owner', { ...updated, reportId: 'extra', factKey: 'progress',
    kind: 'result', summary: '验收完成', decision: undefined }).status, 'recorded');
  const feed = await read('/secretary/feed');
  assert.deepEqual(feed.entries.flatMap(item => item.reports.map(r => r.reportId)), ['second', 'extra']);
  assert.equal(feed.pendingCount, 1);
  const bounded = kernel.secretaryFeed('owner', 0, 1, true);
  assert.equal(bounded.entries[0].reports[0].reportId, 'extra');
  assert.deepEqual(bounded.olderPending.map(item => item.reportId), ['second']);
  assert.deepEqual((await read('/secretary/feed?recent=1')).olderPending, []);
  const endpoint = '/projects/garden/directives';
  const choose = (commandId, sourceReportId, optionId = 'deliver', expectedVersion = kernel.status('owner')[0].version) =>
    ({ version: 1, commandId, expectedVersion, directive: { kind: 'choose', sourceReportId, payload: { optionId } } });
  assert.equal((await post(endpoint, choose('unauth', 'second'), { 'Content-Type': 'application/json' })).status, 401);
  assert.equal((await post('/projects/foreign/directives', choose('foreign', 'second'))).status, 404);
  assert.equal((await (await post(endpoint, choose('expired-view', 'second', 'deliver', 1))).json()).reason, 'version_conflict');
  assert.equal((await (await post(endpoint, choose('stale', 'first'))).json()).reason, 'source_report_not_current');
  assert.equal((await (await post(endpoint, choose('bad-option', 'second', 'missing'))).json()).reason, 'unknown_report_option');
  const applied = choose('select', 'second');
  const first = await post(endpoint, applied);
  assert.equal(first.status, 200);
  const retry = await post(endpoint, applied);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), await first.json());
  assert.equal((await (await post(endpoint, choose('second-select', 'second'))).json()).reason, 'source_report_not_current');
  assert.equal((await read(endpoint)).directives.length, 1);
  const after = await read('/secretary/feed?after=' + feed.entries.at(-1).sequence);
  assert.equal(after.pendingCount, 0);
  assert.equal(after.entries.length, 1);
  assert.equal(after.entries[0].directive.optionLabel, '交付修复');
  assert.deepEqual(kernel.secretaryFeed('owner', 0, 1, true).olderPending, []);
  const recent = await read('/secretary/feed?recent=1');
  assert.equal(recent.entries.flatMap(entry => entry.reports ?? []).find(item => item.reportId === 'second').state, 'answered');
  assert.equal(kernel.events('owner', 0).filter(event => event.type === 'department.report_recorded').length, 3);
  assert.deepEqual(kernel.secretaryFeed('another', 0).entries, []);
});

test('scheduled briefings honor quiet hours and shared attention, and expiry defers a decision once', async t => {
  const db = await Storage.open(':memory:');
  t.after(() => db.close());
  let now = at(2, 7);
  const kernel = new Governance(db, { now: () => now });
  const command = owner(kernel, 'owner', 'garden');
  command('CreateProject', { title: 'Garden', workspace: '/fixture' });
  command('ActivateCharter', charter);
  configure(command, { quietHours: { startMinute: 22 * 60, endMinute: 9 * 60 } });
  const report = (id, kind = 'result', decision) => kernel.reportFromDepartment('owner', {
    projectId: 'garden', reportId: id, factKey: id, causationId: id, department: 'engineering', createdAt: now,
    kind, urgency: 'now', summary: id, evidenceRefs: [], decision,
  });
  report('first');
  now = at(2, 8, 30);
  report('risk', 'risk');
  report('decision', 'decision', { options, recommendedOptionId: 'deliver', expiresAt: at(2, 16), safeDefault: 'defer' });
  assert.equal(kernel.produceDueSecretary(), false);
  assert.equal(kernel.secretaryFeed('owner', 0).entries.length, 0);
  now = at(2, 9);
  assert.equal(kernel.produceDueSecretary(), true);
  assert.equal(kernel.produceDueSecretary(), false);
  let feed = kernel.secretaryFeed('owner', 0);
  assert.equal(feed.entries[0].kind, 'morning');
  assert.deepEqual(feed.entries[0].reports.map(item => item.reportId), ['decision', 'risk', 'first']);

  report('immediate');
  report('over-limit');
  feed = kernel.secretaryFeed('owner', 0);
  assert.deepEqual(feed.entries.map(item => item.kind), ['morning', 'immediate']);
  now = at(2, 18);
  assert.equal(kernel.secretaryFeed('owner', 0).pendingCount, 0);
  const expired = command('RecordProjectDirective', { kind: 'choose', sourceReportId: 'decision', payload: { optionId: 'hold' } });
  assert.equal(expired.reason, 'report_decision_expired');
  now = at(2, 21);
  assert.equal(kernel.produceDueSecretary(), true);
  assert.deepEqual(kernel.secretaryFeed('owner', 0).entries.at(-1).reports.map(item => item.reportId), ['over-limit']);
  now = at(3, 9);
  assert.equal(kernel.produceDueSecretary(), true);
  assert.equal(kernel.secretaryFeed('owner', 0).entries.at(-1).reports[0].state, 'expired');
  assert.equal(kernel.projectDirectives('owner', 'garden').length, 0);
  now = at(4, 9);
  assert.equal(kernel.produceDueSecretary(), false);
  db.db.prepare('INSERT INTO owner_attention_digests (owner_id,created_at,local_day,snapshot) VALUES (?,?,?,?)')
    .run('owner', now, '2026-12-04', '[]');
  const deliveries = kernel.secretaryFeed('owner', 0).entries.length;
  report('legacy-budget');
  assert.equal(kernel.secretaryFeed('owner', 0).entries.length, deliveries);
  now = at(4, 21);
  assert.equal(kernel.produceDueSecretary(), true);
  assert.equal(kernel.secretaryFeed('owner', 0).entries.at(-1).reports[0].reportId, 'legacy-budget');
  assert.deepEqual(kernel.secretaryFeed('owner', 0).schedule, { timeZone: 'UTC', morningMinute: 510, eveningMinute: 1260 });
});

for (const policy of ['dailyLimitZero', 'quietHours']) test(`Owner-requested confirmations remain readable with ${policy} without sending notifications`, async t => {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const now = () => at(3, 7);
  const kernel = new Governance(storage, { now });
  const command = owner(kernel, 'owner', 'garden');
  command('CreateProject', { title: 'Garden', workspace: '/fixture' });
  command('ActivateCharter', charter);
  assert.equal(configure(command, policy === 'dailyLimitZero' ? { dailyLimit: 0 }
    : { dailyLimit: 3, quietHours: { startMinute: 22 * 60, endMinute: 9 * 60 } }).verdict, 'allow');
  let models = 0;
  let notifications = 0;
  const delivery = new EngineeringDelivery(storage.db, kernel, 'owner', () => ({ kind: 'codex', bin: '/never-called' }),
    undefined, async () => { models++; return 'done'; }, now);
  const secretary = new SecretaryAgent(storage.db, kernel, 'owner', { now, workspace: '/never-written', agent: () => undefined,
    notify: async () => { notifications++; } });
  await secretary.notifyNext();
  const server = controlServer(kernel, { ownerId: 'owner', token: 'owner-requested-confirmation', delivery, secretary, now });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = 'http://127.0.0.1:' + server.address().port + '/v1';
  const headers = { Authorization: 'Bearer owner-requested-confirmation', 'Content-Type': 'application/json' };
  const post = (path, body) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
  const read = async path => (await fetch(base + path, { headers })).json();
  assert.equal((await post('/engineering/scope', { projectId: 'garden', goal: 'Owner asked to prepare this goal' })).status, 200);
  const scope = kernel.departmentReports('owner', 0)[0];
  assert.equal(scope.state, 'open');
  assert.equal(kernel.reportFromDepartment('owner', {
    projectId: 'garden', reportId: 'another-decision', causationId: 'another-decision', department: 'engineering',
    factKey: 'another-decision', createdAt: now(), kind: 'decision', urgency: 'now', summary: 'Also needs a decision', evidenceRefs: [],
    decision: { options, recommendedOptionId: 'deliver', expiresAt: now() + 3_600_000, safeDefault: 'defer' },
  }).status, 'recorded');
  assert.deepEqual((await read('/secretary/feed')).entries, []);
  assert.equal((await read('/secretary/feed')).pendingCount, 0, 'incremental consumers retain the announced-only count');
  assert.equal((await fetch(base + '/secretary/feed?recent=1')).status, 401);
  for (let reads = 0; reads < 2; reads++) {
    const workbench = await read('/secretary/feed?recent=1');
    assert.equal(workbench.pendingCount, 2);
    assert.deepEqual(workbench.entries, []);
    assert.deepEqual(new Set(workbench.olderPending.map(row => row.reportId)), new Set([scope.reportId, 'another-decision']));
    assert.ok(workbench.olderPending.every(row => row.state === 'open' && row.deliveredAt === null));
    assert.equal(storage.db.prepare("SELECT count(*) AS n FROM secretary_feed WHERE owner_id='owner'").get().n, 0,
      'opening the workbench does not create a proactive delivery');
    assert.equal(storage.db.prepare('SELECT count(*) AS n FROM department_reports WHERE delivered_at IS NOT NULL').get().n, 0);
    assert.equal(await secretary.notifyNext(), false);
  }
  assert.equal(await delivery.next(), false, 'preparing and reading an offer does not dispatch engineering work');
  assert.deepEqual([models, notifications, secretary.notificationDeliveries().length], [0, 0, 0]);
  const selected = await post('/projects/garden/directives', { version: 1, commandId: 'choose-visible-offer',
    expectedVersion: scope.projectVersion,
    directive: { kind: 'choose', sourceReportId: scope.reportId, payload: { optionId: 'continue' } } });
  assert.equal(selected.status, 200);
  assert.equal((await selected.json()).verdict, 'allow');
  const after = await read('/secretary/feed?recent=1');
  assert.equal(after.pendingCount, 1);
  assert.deepEqual(after.olderPending.map(row => row.reportId), ['another-decision']);
  assert.equal(await secretary.notifyNext(), false, 'the explicit decision receipt is not a popup');
  assert.equal(notifications, 0);
});

test('the workbench retains all open decisions beyond its history limit and filters unavailable decisions by Owner', async t => {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  let now = at(3, 7);
  const kernel = new Governance(storage, { now: () => now });
  const command = owner(kernel, 'owner', 'garden');
  command('CreateProject', { title: 'Garden', workspace: '/fixture' });
  command('ActivateCharter', charter);
  configure(command, { dailyLimit: 0 });
  const report = (reportId, overrides = {}, ownerId = 'owner') => kernel.reportFromDepartment(ownerId, {
    projectId: 'garden', reportId, factKey: reportId, causationId: reportId, department: 'engineering', createdAt: now,
    kind: 'decision', urgency: 'now', summary: reportId, evidenceRefs: [],
    decision: { options, recommendedOptionId: 'deliver', expiresAt: now + 3_600_000, safeDefault: 'defer' }, ...overrides,
  });
  for (let index = 0; index < 130; index++) assert.equal(report('pending-' + index).status, 'recorded');
  assert.equal(report('replaced', { factKey: 'changing' }).status, 'recorded');
  assert.equal(report('replacement', { factKey: 'changing' }).status, 'recorded');
  assert.equal(report('expires', { decision: { options, recommendedOptionId: 'deliver', expiresAt: now + 1, safeDefault: 'defer' } }).status, 'recorded');
  now += 2;
  assert.equal(command('RecordProjectDirective', { kind: 'choose', sourceReportId: 'pending-0', payload: { optionId: 'hold' } }).verdict, 'allow');
  const stopped = owner(kernel, 'owner', 'stopped');
  stopped('CreateProject', { title: 'Stopped', workspace: '/fixture/stopped' });
  stopped('ActivateCharter', charter);
  assert.equal(report('no-longer-visible', { projectId: 'stopped' }).status, 'recorded');
  assert.equal(stopped('RecordProjectDirective', { kind: 'stop', payload: {} }).verdict, 'allow');
  const foreign = owner(kernel, 'another', 'garden');
  foreign('CreateProject', { title: 'Private', workspace: '/fixture/another' });
  assert.equal(report('foreign-decision', {}, 'another').status, 'recorded');
  const workbench = kernel.secretaryFeed('owner', 0, 1, true);
  assert.equal(workbench.entries.length, 1);
  assert.equal(workbench.pendingCount, 130);
  assert.equal(workbench.olderPending.length, 130, 'actionable decisions are not truncated to the 100-row default history');
  assert.ok(workbench.olderPending.every(row => row.deliveredAt === null && row.state === 'open'));
  const ids = new Set(workbench.olderPending.map(row => row.reportId));
  for (const excluded of ['pending-0', 'replaced', 'expires', 'no-longer-visible', 'foreign-decision']) assert.equal(ids.has(excluded), false);
  assert.ok(ids.has('pending-1') && ids.has('pending-129') && ids.has('replacement'));
  const beyondHistory = kernel.secretaryFeed('owner', Number.MAX_SAFE_INTEGER, 1, true);
  assert.equal(beyondHistory.entries.length, 0);
  assert.equal(beyondHistory.olderPending.length, 130, 'a feed cursor is not a decision cutoff');
  assert.equal(kernel.secretaryFeed('owner', 0).pendingCount, 0, 'proactive-feed semantics remain unchanged');
});

test('stop fences project wakeups through restart, and continue, timed pause and handover stay scoped', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'perpetua-secretary-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'owner.sqlite');
  let now = at(2, 9);
  let db = await Storage.open(file);
  t.after(() => db.close());
  let kernel = new Governance(db, { now: () => now });
  let command = owner(kernel, 'owner', 'garden');
  command('CreateProject', { title: 'Garden', workspace: '/fixture' });
  command('ActivateCharter', charter);
  const report = { projectId: 'garden', reportId: 'first', factKey: 'progress', causationId: 'first',
    department: 'engineering', createdAt: now, kind: 'result', urgency: 'now', summary: '已验收', evidenceRefs: ['verified1'] };
  assert.equal(kernel.reportFromDepartment('owner', report).status, 'recorded');
  assert.ok(kernel.status('owner')[0].wake);
  const stop = command('RecordProjectDirective', { kind: 'stop', payload: {} });
  assert.equal(stop.verdict, 'allow');
  assert.equal(kernel.status('owner')[0].state, 'paused');
  assert.equal(kernel.status('owner')[0].wake, null);
  assert.deepEqual(kernel.secretaryFeed('owner', 0).entries[0].reports, []);
  assert.equal(command('SetBudget', { units: 20 }).verdict, 'allow');
  assert.equal(kernel.status('owner')[0].wake, null);
  assert.equal(command('ResumeProject', {}).reason, 'project_stopped');
  assert.equal(kernel.reportFromDepartment('owner', { ...report, reportId: 'new' }).reason, 'project_stopped');
  db.close();
  now += 60_000;
  db = await Storage.open(file);
  kernel = new Governance(db, { now: () => now });
  command = owner(kernel, 'owner', 'garden');
  assert.equal(kernel.status('owner')[0].departmentStatus.stoppedAt, at(2, 9));
  assert.equal(kernel.produceDueBrief(), false);
  assert.equal(kernel.claimPlanning(), undefined);
  assert.equal(command('RecordProjectDirective', { kind: 'continue', payload: { constraint: '先验收' } }).verdict, 'allow');
  assert.ok(kernel.status('owner')[0].wake);
  assert.equal(command('RecordProjectDirective', { kind: 'pause', payload: { condition: '等到约定时间' }, expiresAt: now + 120_000 }).verdict, 'allow');
  assert.equal(kernel.status('owner')[0].state, 'paused');
  assert.equal(kernel.produceDueSecretary(), false);
  now += 120_000;
  const runtime = new Runtime(kernel, async () => ({ wait: 'fixture' }), {}, {});
  // The live runtime checks secretary slots; repeated ticks first consume any due legacy brief.
  await runtime.tick();
  await runtime.tick();
  await runtime.tick();
  assert.equal(kernel.status('owner')[0].state, 'active');
  assert.equal(command('RecordProjectDirective', { kind: 'handover', payload: { department: 'operations' } }).verdict, 'allow');
  assert.equal(kernel.reportFromDepartment('owner', { ...report, reportId: 'wrong-dept' }).reason, 'department_mismatch');
  assert.equal(kernel.reportFromDepartment('owner', { ...report, reportId: 'right-dept', department: 'operations' }).status, 'recorded');
  assert.deepEqual(kernel.projectDirectives('owner', 'garden').map(item => item.kind), ['stop', 'continue', 'pause', 'handover']);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { Storage } from '../dist/core/storage.js';

const day = 86_400_000, token = 'product-operations-test-token';
const snap = (capturedAt, extra = {}) => ({
  version: 1, source: 'tradingagents.sqlite.v1', capturedAt, windowStart: capturedAt - 30 * day,
  newAccounts: 0, olderReauthenticated: null, scheduledRules: { active: 3, failed: 1 }, unansweredFeedback: 2, ...extra,
});

function project(g, id, business, owner = 'owner') {
  const command = (type, payload, expectedVersion) => g.command(owner, { version: 1, commandId: id + type,
    projectId: id, type, payload, ...(expectedVersion ? { expectedVersion } : {}) });
  assert.equal(command('CreateProject', { title: id, workspace: '/tmp/' + id }).verdict, 'allow');
  assert.equal(command('ActivateCharter', { purpose: 'test', reportIntervalMs: 60000 }, 1).verdict, 'allow');
  if (business) assert.equal(command('RecordProjectDirective', { kind: 'handover', payload: { department: 'business' } }, 2).verdict, 'allow');
}

async function serve(g, t) {
  const server = controlServer(g, { ownerId: 'owner', token });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}
const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
const post = (url, value, id = 'trading', auth = headers) =>
  fetch(url + '/v1/projects/' + id + '/product-operations/snapshots',
    { method: 'POST', headers: auth, body: JSON.stringify(value) });

test('Owner control imports an aggregate through department reports and secretary digest; durable replay and fences', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'product-operations-'));
  let storage = await Storage.open(join(dir, 'owner.sqlite'));
  t.after(async () => { storage.close(); await rm(dir, { recursive: true, force: true }); });
  // With no owner policy the secretary uses the host's local time for its 08:30 digest.
  let now = new Date(2026, 11, 10, 9).getTime();
  const clock = { now: () => now };
  let g = new Governance(storage, clock);
  project(g, 'trading', true);
  project(g, 'other', false);
  project(g, 'elsewhere', true, 'private-owner');
  const url = await serve(g, t), first = snap(now - 1_000);
  assert.equal((await post(url, first, 'trading', {})).status, 401);
  assert.equal((await post(url, first, 'other')).status, 409);
  assert.equal((await post(url, first, 'elsewhere')).status, 404);
  assert.equal((await post(url, { ...first, email: 'never-stored@example.test' })).status, 400);
  assert.equal((await post(url, { ...first, scheduledRules: { active: 0, failed: 1 } })).status, 400);
  assert.equal((await post(url, snap(now + 10))).status, 409);
  const receipt = await (await post(url, first)).json();
  assert.equal(receipt.status, 'recorded');
  assert.deepEqual(await (await post(url, first)).json(), { ...receipt, status: 'duplicate' });
  assert.equal((await (await post(url, { ...first, newAccounts: 2 })).json()).reason, 'snapshot_time_conflict');
  assert.equal((await (await post(url, snap(first.capturedAt - 1))).json()).reason, 'stale_report');
  const data = await (await fetch(url + '/v1/inbox', { headers })).json();
  assert.deepEqual(data.productOperations[0].snapshot, first);
  assert.match(data.productOperations[0].summary, /注册 0，老账号重新认证 未知/);
  assert.equal(g.departmentReports('owner', 0).filter(r => r.productOperations).length, 1);
  assert.deepEqual(g.latestProductOperations('private-owner'), []);
  now += day;
  assert.equal(g.produceDueSecretary(), true);
  const delivered = g.secretaryFeed('owner', 0).entries.flatMap(entry => entry.reports ?? []);
  assert.equal(delivered.filter(r => r.reportId === receipt.reportId).length, 1);
  assert.equal(g.produceDueSecretary(), false);
  storage.close();
  storage = await Storage.open(join(dir, 'owner.sqlite'));
  g = new Governance(storage, clock);
  const restarted = await serve(g, t);
  assert.equal((await (await post(restarted, first)).json()).status, 'duplicate');
  const improved = snap(now - 1, { scheduledRules: { active: 3, failed: 0 } });
  assert.equal((await (await post(restarted, improved)).json()).status, 'recorded');
  assert.deepEqual(g.latestProductOperations('owner')[0].snapshot, improved);
  for (const [kind, expectedVersion] of [['pause', 3], ['continue', 4], ['stop', 5]]) {
    assert.equal(g.command('owner', { type: 'RecordProjectDirective', version: 1, projectId: 'trading', commandId: kind,
      expectedVersion, payload: { kind, payload: {} } }).verdict, 'allow');
    if (kind !== 'continue') assert.equal((await post(restarted, snap(now))).status, 409);
  }
  assert.deepEqual(g.latestProductOperations('owner'), []);
});

test('TradingAgents collector supplies only totals through the secretary digest and distinguishes missing sources', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'trading-ops-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'test #1.sqlite');
  const db = new DatabaseSync(dbPath);
  const recent = new Date(Date.now() - day).toISOString().replace('T', ' ').slice(0, -1);
  db.exec(`CREATE TABLE users (created_at TEXT, last_login_at TEXT, email TEXT);
    CREATE TABLE scheduled_analyses (is_active INTEGER,last_run_status TEXT);
    INSERT INTO scheduled_analyses VALUES (1,'failed'),(1,'success'),(0,'failed');`);
  db.prepare('INSERT INTO users VALUES (?,?,?),(?,?,?)').run(recent, recent, 'new@example.test',
    '2020-01-01 00:00:00', recent, 'old@example.test');
  const command = new URL('../scripts/tradingagents-operations-snapshot.py', import.meta.url);
  const { fileURLToPath } = await import('node:url');
  const run = () => execFileSync('python3', [fileURLToPath(command), '--db', dbPath], { encoding: 'utf8' });
  const raw = run(), output = JSON.parse(raw);
  assert.doesNotMatch(raw, /@example|email/);
  assert.deepEqual(output.scheduledRules, { active: 2, failed: 1 });
  assert.equal(output.newAccounts, 1);
  assert.equal(output.olderReauthenticated, 1);
  assert.equal(output.unansweredFeedback, null);
  const control = await Storage.open(':memory:');
  t.after(() => control.close());
  let now = Date.now();
  const g = new Governance(control, { now: () => now });
  project(g, 'trading', true);
  const url = await serve(g, t);
  assert.equal((await post(url, output)).status, 200);

  // A failed rule was disabled, not repaired. The synthetic source is the only writer here.
  db.exec(`CREATE TABLE feedbacks (replied_at TEXT, admin_reply TEXT);
    UPDATE scheduled_analyses SET is_active=0 WHERE last_run_status='failed'`);
  const next = JSON.parse(run());
  assert.equal(next.unansweredFeedback, 0);
  db.close();
  now = Date.now();
  assert.equal((await post(url, next)).status, 200);
  now = new Date(now + day).setHours(9, 0, 0, 0);
  assert.equal(g.produceDueSecretary(), true);
  const feed = await (await fetch(url + '/v1/secretary/feed', { headers })).json();
  assert.doesNotMatch(JSON.stringify(feed), /@example|email/);
  const reports = feed.entries.flatMap(entry => entry.reports ?? []);
  assert.equal(reports.length, 1);
  assert.match(reports[0].summary, /1\/2.*0\/1.*停用.*不能确认恢复/);
});

test('运营部 workbench renders an actual snapshot from control API', { skip: !process.env.PERPETUA_PLAYWRIGHT_MODULE }, async t => {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  let now = Date.now();
  const g = new Governance(storage, { now: () => now });
  project(g, 'trading', true);
  const url = await serve(g, t);
  const r = await post(url, snap(now - 1));
  assert.equal(r.status, 200);
  const { chromium } = await import(process.env.PERPETUA_PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({ executablePath: process.env.PERPETUA_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const verify = async pattern => {
    await page.goto(url + '/#/business');
    await page.locator('#token').fill(token);
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await page.locator('#business-products').getByText(pattern).waitFor({ timeout: 10000 });
    await page.goto('about:blank');
  };
  await verify(/最近一次失败的定时规则 1\/3/);
  assert.equal((await post(url, snap(now, { scheduledRules: { active: 2, failed: 0 } }))).status, 200);
  await verify(/1\/3.*0\/2.*不能确认恢复/);
  now += 2 * day + 1;
  await verify(/已过期.*重新采集/);
});

test('optional live aggregate replay uses only isolated storage', { skip: !process.env.PERPETUA_PRODUCT_REPLAY }, async t => {
  const { readFile } = await import('node:fs/promises');
  const value = JSON.parse(await readFile(process.env.PERPETUA_PRODUCT_REPLAY, 'utf8'));
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const g = new Governance(storage, { now: () => value.capturedAt + 1 });
  project(g, 'trading-replay', true);
  const url = await serve(g, t);
  const first = await (await post(url, value, 'trading-replay')).json();
  assert.equal(first.status, 'recorded');
  const replay = await (await post(url, value, 'trading-replay')).json();
  assert.deepEqual(replay, { ...first, status: 'duplicate' });
  const inbox = await (await fetch(url + '/v1/inbox', { headers })).json();
  assert.deepEqual(inbox.productOperations[0].snapshot, value);
});

test('Expired or empty samples cannot replace a usable reading or prompt stale advice', async t => {
  const db = await Storage.open(':memory:');
  t.after(() => db.close());
  let now = new Date(2026, 11, 10, 8).getTime();
  const g = new Governance(db, { now: () => now });
  project(g, 'trading', true);
  const url = await serve(g, t);
  const inbox = async () => (await (await fetch(url + '/v1/inbox', { headers })).json()).productOperations[0];
  const oldest = snap(now - 2 * day);
  const rejected = await post(url, snap(oldest.capturedAt - 1));
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).reason, 'snapshot_expired');
  const receipt = await (await post(url, oldest)).json();
  assert.equal(receipt.status, 'recorded');
  const empty = await post(url, snap(now, {
    newAccounts: null, olderReauthenticated: null, scheduledRules: null, unansweredFeedback: null,
  }));
  assert.equal(empty.status, 409);
  assert.equal((await empty.json()).reason, 'snapshot_empty');
  assert.deepEqual((await inbox()).snapshot, oldest);
  now += 3_600_000;
  assert.equal(g.produceDueSecretary(), false);
  assert.deepEqual(await (await post(url, oldest)).json(), { ...receipt, status: 'duplicate' });
  const stale = await inbox();
  assert.match(stale.summary, /过期.*重新采集/);
  assert.doesNotMatch(stale.summary, /先核对失败原因/);
  const reports = (await (await fetch(url + '/v1/department-reports', { headers })).json()).reports;
  assert.equal(reports.length, 1);
  assert.equal(reports[0].summary, stale.summary);
  assert.equal((await (await post(url, snap(now))).json()).status, 'recorded');
  assert.doesNotMatch((await inbox()).summary, /过期/);
  now += 12 * 3_600_000;
  assert.equal(g.produceDueSecretary(), true);
});

test('A refreshed observation is not a new incident; a smaller rule pool does not prove recovery', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'product-digest-'));
  const path = join(dir, 'control.sqlite');
  let db = await Storage.open(path);
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  let now = new Date(2026, 11, 10, 8).getTime();
  const clock = { now: () => now };
  let g = new Governance(db, clock);
  project(g, 'trading', true);
  let url = await serve(g, t);
  const feed = async () => (await (await fetch(url + '/v1/secretary/feed', { headers })).json()).entries
    .flatMap(entry => entry.reports ?? []).filter(r => r.productOperations);
  const sample = (extra = {}) => snap(now, { scheduledRules: { active: 8, failed: 2 }, ...extra });
  const first = sample();
  const receipt = await (await post(url, first)).json();
  now += 60_000;
  const next = sample({ newAccounts: 1 });
  await post(url, next);
  now += 3_600_000;
  assert.equal(g.produceDueSecretary(), true);
  assert.deepEqual((await feed()).map(r => r.productOperations), [next]);
  db.close();
  db = await Storage.open(path);
  g = new Governance(db, clock);
  url = await serve(g, t);
  const refresh = sample({ newAccounts: 2 });
  const refreshed = await (await post(url, refresh)).json();
  assert.equal(refreshed.status, 'recorded');
  assert.deepEqual(g.latestProductOperations('owner')[0].snapshot, refresh);
  now += 12 * 3_600_000;
  assert.equal(g.produceDueSecretary(), false);
  assert.deepEqual((await feed()).map(r => r.productOperations), [next]);
  assert.deepEqual(await (await post(url, first)).json(), { ...receipt, status: 'duplicate' });
  const fewer = sample({ scheduledRules: { active: 6, failed: 0 } });
  const observed = await (await post(url, fewer)).json();
  assert.deepEqual(await (await post(url, fewer)).json(), { ...observed, status: 'duplicate' });
  // Another refresh before the digest must not obscure why failure counts fell.
  now += 60_000;
  const latest = await (await post(url, sample({ scheduledRules: fewer.scheduledRules, newAccounts: 5 }))).json();
  now += 12 * 3_600_000;
  assert.equal(g.produceDueSecretary(), true);
  const report = (await feed()).at(-1);
  assert.equal(report.reportId, latest.reportId);
  assert.equal(report.productOperations.newAccounts, 5);
  assert.deepEqual(report.evidenceRefs, [refreshed.reportId]);
  assert.match(report.summary, /2\/8.*0\/6/);
  assert.match(report.summary, /停用.*不能确认恢复/);
  assert.match(report.summary, /同一规则.*自然调度.*送达/);
  assert.doesNotMatch(report.summary, /已恢复|已修复/);
  await post(url, sample({ scheduledRules: null }));
  now += 12 * 3_600_000;
  assert.equal(g.produceDueSecretary(), true);
  assert.match((await feed()).at(-1).summary, /定时规则 未知/);
});

test('Missing counts, feedback changes and pause boundaries remain visible without claiming a fix', async t => {
  const db = await Storage.open(':memory:');
  t.after(() => db.close());
  let now = new Date(2026, 11, 10, 8).getTime();
  const g = new Governance(db, { now: () => now });
  project(g, 'trading', true);
  const url = await serve(g, t);
  const command = (kind, expectedVersion) => g.command('owner', { type: 'RecordProjectDirective',
    version: 1, projectId: 'trading', commandId: kind, expectedVersion, payload: { kind, payload: {} } });
  const send = async extra => assert.equal((await post(url, snap(now, extra))).status, 200);
  const latestBrief = () => g.secretaryFeed('owner', 0).entries.flatMap(entry => entry.reports ?? []).at(-1)?.summary;
  await send({});
  assert.equal(command('pause', 3).verdict, 'allow');
  now += 3_600_000;
  assert.equal(g.produceDueSecretary(), false);
  assert.equal(command('continue', 4).verdict, 'allow');
  assert.equal(g.produceDueSecretary(), true);
  const clear = { scheduledRules: { active: 3, failed: 0 } };
  await send(clear);
  now += 12 * 3_600_000;
  assert.equal(g.produceDueSecretary(), true);
  assert.match(latestBrief(), /1\/3.*0\/3.*不能确认恢复/);
  await send({ ...clear, unansweredFeedback: 4 });
  now += 12 * 3_600_000;
  assert.equal(g.produceDueSecretary(), true);
  assert.match(latestBrief(), /待回复反馈 2 → 4/);
  await send({ ...clear, unansweredFeedback: 4, newAccounts: null });
  now += 12 * 3_600_000;
  assert.equal(g.produceDueSecretary(), true);
  assert.match(latestBrief(), /注册 未知/);
});

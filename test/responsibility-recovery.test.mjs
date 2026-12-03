import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { controlServer } from '../dist/core/control.js';
import { EngineeringDelivery } from '../dist/core/engineering-delivery.js';
import { Governance } from '../dist/core/governance.js';
import { NotificationDeliveryError } from '../dist/core/notification-delivery.js';
import { SecretaryAgent } from '../dist/core/secretary-agent.js';
import { Storage } from '../dist/core/storage.js';

const now = () => Date.parse('2026-12-03T01:00:00Z');

async function historicalDatabase(path, version, employeePreview = false) {
  // Rebuild the historical schema itself; changing only its version would retain newer columns.
  const source = await readFile(new URL('../src/core/storage.ts', import.meta.url), 'utf8');
  const expression = /const migrations = (\[[\s\S]*?\n\]);/.exec(source)?.[1];
  assert.ok(expression, 'the migration array is available');
  const migrations = runInNewContext(expression, Object.create(null), { timeout: 1000 });
  assert.ok(Array.isArray(migrations) && migrations.length >= version);
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
    for (const [index, migration] of (employeePreview ? [...migrations.slice(0,51), ...migrations.slice(53, version + 2)] : migrations.slice(0, version)).entries()) {
      db.exec(migration);
      db.prepare('INSERT INTO schema_migrations(version,applied_at) VALUES (?,?)').run(index + 1, 1000 + index);
    }
    db.exec('COMMIT; PRAGMA foreign_keys=ON');
    return db;
  } catch (error) { db.close(); throw error; }
}

test('migration 52 upgrades a real v51 disk database while preserving responsibilities and a pre-migration backup', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'perpetua-responsibility-migration-'));
  const path = join(directory, 'employee.sqlite');
  let upgraded;
  let backup;
  t.after(async () => { upgraded?.close(); backup?.close(); await rm(directory, { recursive: true, force: true }); });

  const old = await historicalDatabase(path, 51);
  let previous;
  let cursor;
  try {
    old.prepare(`INSERT INTO engineering_delivery
      (owner_id,report_id,project_id,project_version,goal,state,check_digest,evidence,finished_at)
      VALUES ('owner','engineering-old','project',3,?,'running','test-digest',?,NULL)`)
      .run(JSON.stringify({ projectId: 'project', goal: 'Preserve this responsibility', check: 'check.mjs' }), JSON.stringify({ prior: 'evidence' }));
    old.prepare(`INSERT INTO operations_drafts(owner_id,project_id,directive_id,report_id,option_id,state,directory,started_at,finished_at,detail)
      VALUES ('owner','project','draft-old','topic-old','topic-1','writing','/existing/draft',100, NULL,'existing draft')`).run();
    old.prepare(`INSERT INTO operations_publications(owner_id,draft_id,project_id,report_id,state,host,media_id,created_at,finished_at,detail,attempts)
      VALUES ('owner','draft-old','project','publish-old','published','publish-host','draft-media-id',100,200,'existing receipt',1)`).run();
    const sequence = Number(old.prepare(`INSERT INTO secretary_feed(owner_id,kind,created_at,body)
      VALUES ('owner','immediate',100,'[]') RETURNING sequence`).get().sequence);
    old.prepare('INSERT INTO secretary_notifications(owner_id,last_sequence,last_immediate_sequence) VALUES (?,?,?)')
      .run('owner', sequence, sequence);
    old.prepare('INSERT INTO article_links VALUES (?,?,?,?,?,?,?,?)')
      .run('owner', 'project', 'draft-old', 'article-digest', 'account-old', 'article-old', 100, 'cohort-old');
    old.prepare('INSERT INTO article_windows VALUES (?,?,?,?,?,?,?,?,?)')
      .run('owner', 'draft-old', 24, 100 + 86_400_000, 'observed', 12, 'verified-source', 200, 150);
    const tables = ['engineering_delivery', 'operations_drafts', 'operations_publications', 'secretary_notifications', 'article_links', 'article_windows'];
    previous = Object.fromEntries(tables.map(table => [table, old.prepare(`SELECT * FROM ${table}`).all().map(row => ({ ...row }))]));
    cursor = sequence;
    assert.deepEqual(old.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(old.prepare('SELECT max(version) AS version FROM schema_migrations').get().version, 51);
  } finally { old.close(); }

  upgraded = await Storage.open(path);
  assert.ok(upgraded.db.prepare('SELECT 1 FROM schema_migrations WHERE version=52').get());
  assert.equal(upgraded.db.prepare('SELECT applied_at FROM schema_migrations WHERE version=51').get().applied_at, 1050);
  for (const [table, rows] of Object.entries(previous)) {
    const actual = upgraded.db.prepare(`SELECT * FROM ${table}`).all().map(row => ({ ...row }));
    if (table === 'engineering_delivery') {
      assert.equal(actual[0].attempt_count, 0);
      assert.equal(actual[0].retry_at, null);
      assert.equal(actual[0].wait_reason, null);
      for (const row of actual) { delete row.attempt_count; delete row.retry_at; delete row.wait_reason; }
    }
    assert.deepEqual(actual.map(row => Object.fromEntries(Object.keys(rows[0]).map(key => [key,row[key]]))), rows, `${table} retains its original work and evidence`);
  }
  assert.equal(upgraded.db.prepare('SELECT last_immediate_sequence FROM secretary_notifications').get().last_immediate_sequence, cursor);
  for (const table of ['engineering_delivery_attempts', 'operations_draft_jobs', 'content_reviews', 'article_publication_evidence',
    'article_window_specs', 'secretary_notification_deliveries', 'secretary_notification_attempts']) {
    assert.equal(upgraded.db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count, 0,
      `${table} does not invent attempts or receipts for historical work`);
  }
  assert.deepEqual(upgraded.db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(upgraded.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  const backups = (await readdir(directory)).filter(name => name.startsWith('employee.sqlite.before-v52.'));
  assert.equal(backups.length, 1);
  backup = new DatabaseSync(join(directory, backups[0]), { readOnly: true });
  assert.equal(backup.prepare('SELECT max(version) AS version FROM schema_migrations').get().version, 51);
  assert.deepEqual(backup.prepare('SELECT * FROM engineering_delivery').all().map(row => ({ ...row })), previous.engineering_delivery);
  assert.deepEqual(backup.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(backup.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

for (const version of [51, 52]) test(`migration 53 corrects unverified legacy completions from v${version} without inventing evidence`, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'perpetua-legacy-completion-'));
  const path = join(directory, 'employee.sqlite');
  let upgraded;
  let backup;
  t.after(async () => { upgraded?.close(); backup?.close(); await rm(directory, { recursive: true, force: true }); });
  const old = await historicalDatabase(path, version);
  const goal = JSON.stringify({ projectId: 'project', goal: 'Existing work', check: 'acceptance.test.mjs' });
  const unchecked = JSON.stringify({ projectId: 'project', goal: 'Existing work' });
  const passed = JSON.stringify({ passed: true, output: '# pass 1\n# fail 0' });
  const checkDigest = 'a'.repeat(64);
  const cases = [
    ['unchecked', unchecked, null, null, 'unverified'],
    ['checked-pass', goal, checkDigest, passed, 'done'],
    ['checked-missing', goal, checkDigest, null, 'unverified'],
    ['checked-failed', goal, checkDigest, JSON.stringify({ passed: false, output: '# fail 1' }), 'unverified'],
    ['numeric-pass', goal, checkDigest, '{"passed":1}', 'unverified'],
    ['string-pass', goal, checkDigest, '{"passed":"true"}', 'unverified'],
    ['missing-check', unchecked, checkDigest, passed, 'unverified'],
    ['missing-digest', goal, null, passed, 'unverified'],
    ['malformed-evidence', goal, checkDigest, 'not-json', 'unverified'],
    ['malformed-goal', 'not-json', checkDigest, passed, 'unverified'],
  ];
  let previous;
  let versions;
  try {
    for (const [id, scope, digest, evidence] of cases) old.prepare(`INSERT INTO engineering_delivery
      (owner_id,report_id,project_id,project_version,goal,state,check_digest,evidence,finished_at)
      VALUES (?,?,'project',3,?,'done',?,?,2000)`)
      .run(id.startsWith('malformed') ? 'corrupt' : 'owner', id, scope, digest, evidence);
    previous = old.prepare('SELECT * FROM engineering_delivery ORDER BY report_id').all().map(row => ({ ...row }));
    versions = old.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
  } finally { old.close(); }

  upgraded = await Storage.open(path);
  const rows = upgraded.db.prepare('SELECT * FROM engineering_delivery ORDER BY report_id').all().map(row => ({ ...row }));
  const expectedStates = new Map(cases.map(([id, , , , state]) => [id, state]));
  for (const row of rows) {
    assert.equal(row.state, expectedStates.get(row.report_id), row.report_id);
    assert.equal(row.attempt_count, 0, 'migration does not invent an Agent invocation');
    if (version === 51) { delete row.attempt_count; delete row.retry_at; delete row.wait_reason; }
    const original = previous.find(item => item.report_id === row.report_id);
    assert.deepEqual(Object.fromEntries(Object.keys(original).map(key => [key,row[key]])), { ...original, state: expectedStates.get(row.report_id) }, 'only the completion classification changes');
  }
  assert.equal(upgraded.db.prepare('SELECT max(version) AS version FROM schema_migrations').get().version, 56);
  assert.deepEqual(upgraded.db.prepare('SELECT * FROM schema_migrations WHERE version<=? ORDER BY version').all(version), versions);
  for (const table of ['engineering_delivery_attempts', 'department_calls', 'department_reports']) {
    assert.equal(upgraded.db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count, 0);
  }
  const delivery = new EngineeringDelivery(upgraded.db, new Governance(upgraded), 'owner', () => undefined);
  for (const item of delivery.overview()) assert.equal(item.state, expectedStates.get(item.reportId));
  assert.equal(await delivery.next(), false, 'historical completions do not enter the execution queue');
  assert.deepEqual(upgraded.db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(upgraded.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');

  const backups = (await readdir(directory)).filter(name => name.startsWith(`employee.sqlite.before-v${version + 1}.`));
  assert.equal(backups.length, 1);
  backup = new DatabaseSync(join(directory, backups[0]), { readOnly: true });
  assert.deepEqual(backup.prepare('SELECT * FROM engineering_delivery ORDER BY report_id').all().map(row => ({ ...row })), previous);
  assert.deepEqual(backup.prepare('SELECT * FROM schema_migrations ORDER BY version').all(), versions);
  const after = upgraded.db.prepare('SELECT * FROM engineering_delivery ORDER BY report_id').all();
  const applied = upgraded.db.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
  upgraded.close();
  upgraded = await Storage.open(path);
  assert.deepEqual(upgraded.db.prepare('SELECT * FROM engineering_delivery ORDER BY report_id').all(), after);
  assert.deepEqual(upgraded.db.prepare('SELECT * FROM schema_migrations ORDER BY version').all(), applied);
  assert.deepEqual((await readdir(directory)).filter(name => name.startsWith('employee.sqlite.before-') && !/-(shm|wal)$/.test(name)), backups);
});

test('notification recovery and engineering overview APIs authenticate and isolate each Owner', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'perpetua-responsibility-api-'));
  const storage = await Storage.open(join(directory, 'employee.sqlite'));
  const servers = [];
  t.after(async () => {
    await Promise.all(servers.map(server => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); })));
    storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  const governance = new Governance(storage, { now });
  const owners = new Map();
  for (const ownerId of ['owner-a', 'owner-b']) {
    assert.equal(governance.command(ownerId, { version: 1, commandId: 'create', type: 'CreateProject', projectId: 'shared',
      payload: { title: ownerId, workspace: join(directory, ownerId) } }).verdict, 'allow');
    const secretary = new SecretaryAgent(storage.db, governance, ownerId, { now, workspace: join(directory, ownerId), agent: () => undefined,
      notify: async () => { throw new NotificationDeliveryError('permanent', 'channel unavailable'); } });
    await secretary.notifyNext();
    const reportId = 'notice-' + ownerId;
    assert.equal(governance.reportFromDepartment(ownerId, {
      reportId, projectId: 'shared', department: 'engineering', kind: 'risk', urgency: 'now', summary: 'Private progress of ' + ownerId,
      createdAt: now(), causationId: reportId, factKey: reportId, evidenceRefs: ['shared'],
    }).status, 'recorded');
    assert.equal(await secretary.notifyNext(), true);
    const sequence = secretary.notificationDeliveries()[0].feedSequence;
    assert.equal(secretary.notificationDeliveries()[0].state, 'failed');
    const delivery = new EngineeringDelivery(storage.db, governance, ownerId, () => undefined);
    storage.db.prepare(`INSERT INTO engineering_delivery
      (owner_id,report_id,project_id,project_version,goal,state,attempt_count,evidence)
      VALUES (?,?,'shared',1,?,'unverified',1,?)`)
      .run(ownerId, reportId, JSON.stringify({ projectId: 'shared', goal: 'Private goal of ' + ownerId }), JSON.stringify({ owner: ownerId }));
    storage.db.prepare(`INSERT INTO engineering_delivery_attempts
      (owner_id,report_id,attempt,agent,context,state,started_at,finished_at)
      VALUES (?,?,1,'codex',?,'returned',?,?)`).run(ownerId, reportId, JSON.stringify({ owner: ownerId }), now(), now());
    const token = 'token-' + ownerId;
    const server = controlServer(governance, { ownerId, token, secretary, delivery, now });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port + '/v1';
    const request = (path, data, credential = token) => fetch(base + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    owners.set(ownerId, { secretary, sequence, request, token });
  }
  const a = owners.get('owner-a');
  const b = owners.get('owner-b');
  for (const path of ['/secretary/notifications', `/secretary/notifications/${a.sequence}/attempts`, '/engineering']) {
    assert.equal((await a.request(path, undefined, b.token)).status, 401);
  }
  assert.equal((await a.request('/secretary/notifications/retry', { feedSequence: a.sequence }, b.token)).status, 401);
  const listed = await (await a.request('/secretary/notifications?ownerId=owner-b')).json();
  assert.deepEqual(listed.deliveries.map(row => row.feedSequence), [a.sequence]);
  assert.deepEqual(listed.deliveries.map(row => row.state), ['failed']);
  const attempts = await (await a.request(`/secretary/notifications/${a.sequence}/attempts`)).json();
  assert.deepEqual(attempts.attempts.map(row => [row.attempt, row.state, row.error]), [[1, 'failed', 'channel unavailable']]);
  assert.deepEqual(await (await a.request(`/secretary/notifications/${b.sequence}/attempts`)).json(), { attempts: [] });
  assert.equal((await a.request('/secretary/notifications/retry', { feedSequence: b.sequence })).status, 409);
  assert.equal(b.secretary.notificationDeliveries()[0].state, 'failed');
  assert.equal((await a.request('/secretary/notifications/retry', { feedSequence: String(a.sequence) })).status, 400);
  assert.equal((await a.request('/secretary/notifications/retry', { feedSequence: a.sequence, ownerId: 'owner-b' })).status, 400);
  assert.equal((await a.request('/secretary/notifications/99999999999999999999/attempts')).status, 400);
  const first = await (await a.request('/secretary/notifications/retry', { feedSequence: a.sequence })).json();
  const second = await (await a.request('/secretary/notifications/retry', { feedSequence: a.sequence })).json();
  assert.equal(first.delivery.state, 'pending');
  assert.deepEqual(second, first);
  assert.equal(a.secretary.notificationAttempts(a.sequence).length, 1, 'queueing a retry has not sent another notification');
  const engineering = await (await a.request('/engineering?projectId=shared&ownerId=owner-b')).json();
  assert.deepEqual(engineering.deliveries.map(row => [row.goal, row.evidence.owner, row.lastAttempt.context.owner]),
    [['Private goal of owner-a', 'owner-a', 'owner-a']]);
  assert.deepEqual(await (await a.request('/engineering?projectId=missing')).json(), { deliveries: [] });
  assert.equal((await a.request('/engineering?projectId=../invalid')).status, 400);
});

for (const version of [52,53]) test('merging main preserves employee preview database v' + version, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'perpetua-employee-preview-'));
  t.after(() => rm(directory,{ recursive:true, force:true }));
  const path = join(directory,'employee.sqlite');
  const preview = await historicalDatabase(path, version, true);
  preview.exec("INSERT INTO employees(owner_id,id,created_at,is_default,name) VALUES ('owner','person',1,1,'小林')");
  preview.exec(`INSERT INTO projects(owner_id,id,title,workspace,steward_id,state,version,priority,created_at,updated_at)
    VALUES ('owner','demo','Demo','/tmp/demo','steward','active',1,0,1,1);
    INSERT INTO engineering_delivery(owner_id,report_id,project_id,project_version,goal,state,employee_id)
    VALUES ('owner','job','demo',1,'{"projectId":"demo","goal":"write"}','done','person');
    INSERT INTO department_reports(owner_id,project_id,report_id,department,fact_key,fact_digest,received_at,body)
    VALUES ('owner','demo','review-job','engineering','delivery-job','digest',1,'{"kind":"result","causationId":"job"}')`);
  preview.close();
  const merged = await Storage.open(path);
  t.after(() => merged.close());
  assert.equal(merged.db.prepare('SELECT state FROM engineering_delivery').get().state, 'done');
  assert.equal(merged.db.prepare('SELECT name FROM employees').get().name, '小林');
  assert.equal(merged.db.prepare('SELECT applied_at FROM schema_migrations WHERE version=54').get().applied_at,1051);
  if (version === 53) assert.equal(merged.db.prepare('SELECT applied_at FROM schema_migrations WHERE version=55').get().applied_at,1052);
  assert.equal(merged.db.prepare('SELECT count(*) AS n FROM engineering_delivery_attempts').get().n,0);
  assert.equal(merged.db.prepare('SELECT count(*) AS n FROM engineering_attempt_history').get().n,0);
  assert.deepEqual(merged.db.prepare('PRAGMA foreign_key_check').all(), []);
});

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

test('migration 52 upgrades a real v51 disk database while preserving responsibilities and a pre-migration backup', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'perpetua-responsibility-migration-'));
  const path = join(directory, 'employee.sqlite');
  let upgraded;
  let backup;
  t.after(async () => { upgraded?.close(); backup?.close(); await rm(directory, { recursive: true, force: true }); });

  // Construct the actual historical schema from the append-only migrations, rather than deleting a version number
  // from a current database (which would leave the new columns and make an upgrade test misleading).
  const source = await readFile(new URL('../src/core/storage.ts', import.meta.url), 'utf8');
  const expression = /const migrations = (\[[\s\S]*?\n\]);/.exec(source)?.[1];
  assert.ok(expression, 'the migration array is available');
  const migrations = runInNewContext(expression, Object.create(null), { timeout: 1000 });
  assert.ok(Array.isArray(migrations) && migrations.length >= 52);
  const old = new DatabaseSync(path);
  let previous;
  let cursor;
  try {
    old.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
    for (const [index, migration] of migrations.slice(0, 51).entries()) {
      old.exec(migration);
      old.prepare('INSERT INTO schema_migrations(version,applied_at) VALUES (?,?)').run(index + 1, 1000 + index);
    }
    old.exec('COMMIT; PRAGMA foreign_keys=ON');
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
    assert.deepEqual(actual, rows, `${table} retains its original work and evidence`);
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

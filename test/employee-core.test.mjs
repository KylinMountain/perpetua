import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { CommandConflict, Governance } from '../dist/core/governance.js';
import { Storage } from '../dist/core/storage.js';

const exec = promisify(execFile);
const command = (type, commandId, payload, fields = {}) => ({
  version: 1, type, commandId, projectId: 'garden', payload, ...fields,
});
const create = command('CreateProject', 'setup', { title: 'Garden', workspace: '/fixture' });
const activate = command('ActivateCharter', 'charter', { purpose: 'Maintain an evidence log', reportIntervalMs: 1_000 }, { expectedVersion: 1 });
const goal = command('SetGoal', 'goal', {
  goalId: 'records', title: 'Records', baseline: 'No verified record', target: 'Reviewed seed list',
  criteria: { kind: 'fixtureValue', expected: 'seed-list' }, reviewIntervalMs: 2_000,
}, { expectedVersion: 2 });

function tempdir(t) {
  const directory = mkdtempSync(join(tmpdir(), 'perpetua-employee-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('commands authorize per authenticated owner, deduplicate normalized requests and retain stale decisions', async t => {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  let now = 100;
  const kernel = new Governance(storage, { now: () => now });
  const created = kernel.command('owner', create);
  assert.equal(created.entityVersion, 1);
  now += 5;
  assert.deepEqual(kernel.command('owner', { ...create, payload: { workspace: '/fixture', title: ' Garden ' } }), created);
  assert.throws(() => kernel.command('owner', { ...create, payload: { ...create.payload, title: 'Different' } }), CommandConflict);
  assert.deepEqual(kernel.status('other'), []);
  assert.equal(kernel.command('other', activate).reason, 'project_not_found');
  assert.equal(kernel.command('owner', activate).entityVersion, 2);
  assert.equal(kernel.command('owner', goal).entityVersion, 3);
  const stale = kernel.command('owner', { ...activate, commandId: 'old' });
  assert.equal(stale.reason, 'version_conflict');
  assert.deepEqual(kernel.command('owner', { ...activate, commandId: 'old' }), stale);
  assert.throws(() => kernel.command('owner', { ...goal, commandId: 'spoof', actor: 'other' }), /unrecognized_keys/);
});

test('state, decision, event and wakeup roll back together on a write fault', async t => {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const clock = { now: () => 400 };
  const kernel = new Governance(storage, clock);
  storage.db.exec(`CREATE TRIGGER fail_wakeup BEFORE INSERT ON wakeups
    BEGIN SELECT RAISE(ABORT, 'injected wakeup failure'); END`);
  assert.throws(() => kernel.command('owner', create), /injected wakeup failure/);
  assert.deepEqual(kernel.status('owner'), []);
  assert.deepEqual(kernel.audit('owner', 0), []);
  assert.deepEqual(kernel.events('owner', 0), []);
  storage.db.exec('DROP TRIGGER fail_wakeup');
  kernel.command('owner', create);
  kernel.command('owner', activate);
  kernel.command('owner', goal);
  assert.deepEqual(kernel.status('owner')[0].wake, {
    dueAt: 400, generation: 3, reasons: ['CreateProject', 'ActivateCharter', 'SetGoal'],
  });
  assert.deepEqual(kernel.events('owner', 1).map(event => event.type), ['ActivateCharter', 'SetGoal']);
  assert.deepEqual(kernel.audit('owner', 0).map(entry => entry.entityVersion), [1, 2, 3]);
});

test('Node SQLite migration, project foreign keys and online backup are verified on disk', async t => {
  const directory = tempdir(t);
  const livePath = join(directory, 'employee.sqlite');
  const backupPath = join(directory, 'backup.sqlite');
  const storage = await Storage.open(livePath);
  try {
    const kernel = new Governance(storage);
    kernel.command('owner', create);
    assert.equal(storage.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(storage.db.prepare('SELECT version FROM schema_migrations').get().version, 1);
    assert.throws(() => storage.db.prepare('INSERT INTO mandates VALUES (?, ?, ?, ?, ?, ?, NULL, 1)')
      .run('other', 'garden', 'missing', 'fixture.write', 4, 1_000), /FOREIGN KEY/);
    await storage.backupTo(backupPath);
    kernel.command('owner', activate);
  } finally {
    storage.close();
  }
  const copy = await Storage.open(backupPath);
  try {
    assert.equal(copy.db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.equal(new Governance(copy).status('owner')[0].state, 'draft');
  } finally {
    copy.close();
  }
  const reopened = await Storage.open(livePath);
  try {
    assert.equal(new Governance(reopened).status('owner')[0].state, 'active');
    reopened.db.exec('INSERT INTO schema_migrations VALUES (2, 0)');
  } finally {
    reopened.close();
  }
  await assert.rejects(Storage.open(livePath), /Unsupported Perpetua schema version/);
  const legacyPath = join(directory, 'old.sqlite');
  const legacy = new DatabaseSync(legacyPath);
  legacy.exec('CREATE TABLE legacy(id TEXT)');
  legacy.close();
  await assert.rejects(Storage.open(legacyPath), /not a Perpetua employee database/);
});

test('employee CLI and authenticated daemon preserve state across process death and exclude a second writer', { timeout: 10_000 }, async t => {
  const directory = tempdir(t);
  const env = { ...process.env, PERPETUA_EMPLOYEE_DB: join(directory, 'employee.sqlite'), PERPETUA_CONTROL_TOKEN: 'fixture-token' };
  const childProcesses = new Set();
  t.after(async () => {
    await Promise.all([...childProcesses].map(async child => {
      child.kill('SIGKILL');
      await once(child, 'close');
    }));
  });
  async function start() {
    const child = spawn(process.execPath, ['dist/cli.js', 'employee', 'start', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    childProcesses.add(child);
    let errors = '';
    child.stderr.on('data', data => { errors += data; });
    const lines = createInterface({ input: child.stdout });
    const closed = once(child, 'close').then(([code]) => {
      childProcesses.delete(child);
      return code;
    });
    const first = await Promise.race([
      once(lines, 'line').then(([line]) => JSON.parse(line)),
      closed.then(code => { throw new Error(`Daemon exited ${code}: ${errors}`); }),
    ]);
    return { child, closed, port: first.address.port };
  }
  const first = await start();
  const endpoint = `http://127.0.0.1:${first.port}/v1`;
  const authorized = port => ({ ...env, PERPETUA_CONTROL_PORT: String(port) });
  assert.equal((await fetch(`${endpoint}/status`)).status, 401);
  const path = join(directory, 'project.json');
  writeFileSync(path, JSON.stringify(create));
  const applied = await exec(process.execPath, ['dist/cli.js', 'employee', 'command', path], { env: authorized(first.port) });
  assert.equal(JSON.parse(applied.stdout).verdict, 'allow');
  await assert.rejects(
    exec(process.execPath, ['dist/cli.js', 'employee', 'start', '0'], { env }),
    /data directory lock/,
  );
  first.child.kill('SIGKILL');
  await first.closed;
  const second = await start();
  const status = await exec(process.execPath, ['dist/cli.js', 'employee', 'status'], { env: authorized(second.port) });
  assert.equal(JSON.parse(status.stdout).projects[0].id, 'garden');
  second.child.kill('SIGTERM');
  assert.equal(await second.closed, 0);
});

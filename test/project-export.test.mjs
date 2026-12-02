import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { Storage } from '../dist/core/storage.js';

const exec = promisify(execFile);

test('the CLI exports a consistent project and its retained history without exposing another scope', async t => {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  let now = 1_000;
  const kernel = new Governance(storage, { now: () => now });
  const send = (owner, projectId, type, commandId, payload, expectedVersion) => kernel.command(owner, {
    version: 1, projectId, type, commandId, payload, ...(expectedVersion ? { expectedVersion } : {}),
  });
  for (const [owner, projectId, title] of [['owner','garden','Garden'], ['owner','studio','Studio Secret'],
    ['somebody-else','garden','Unrelated private project'], ['somebody-else','private','Foreign']]) {
    assert.equal(send(owner, projectId, 'CreateProject', `new-${projectId}`, { title, workspace: '/private/fixture-workspace' }).verdict, 'allow');
    assert.equal(send(owner, projectId, 'ActivateCharter', `activate-${projectId}`, { purpose: 'Export facts', reportIntervalMs: 1_000 }, 1).verdict, 'allow');
  }
  for (let index = 0; index < 110; index++) {
    const result = send('owner', 'garden', 'UpdatePriority', `priority-${index}`, { priority: index % 4 }, index + 2);
    assert.equal(result.verdict, 'allow', result.reason);
  }
  now = 2_000;
  while (kernel.produceDueBrief()) { /* Capture all eligible projects in the same window. */ }
  const before = kernel.status('owner');
  const tableSize = table => storage.db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count;
  const journalCount = tableSize('outbox');
  const decisionsCount = tableSize('decisions');
  const token = 'project-export-fixture';
  const server = controlServer(kernel, { ownerId: 'owner', token });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(done => server.close(done)));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}/v1/export-project`;
  assert.equal((await fetch(`${base}/garden`)).status, 401);
  assert.equal((await fetch(`${base}/private`, { headers: { Authorization: `Bearer ${token}` } })).status, 404);
  const env = { ...process.env, PERPETUA_CONTROL_TOKEN: token, PERPETUA_CONTROL_PORT: String(port) };
  const response = await exec(process.execPath, ['dist/cli.js', 'employee', 'export-project', 'garden'], { env });
  const exported = JSON.parse(response.stdout);
  assert.equal(exported.schemaVersion, 1);
  assert.equal(exported.kind, 'perpetua.project-operations');
  assert.equal(exported.exportedAt, now);
  assert.equal(exported.project.title, 'Garden');
  assert.equal(exported.project.workspace, undefined);
  assert.equal(exported.project.version, 112);
  assert.equal(exported.decisions.length, 112);
  assert.ok(exported.events.length > 100);
  assert.equal(exported.briefs.length, 1);
  assert.ok([...exported.events, ...exported.briefs, ...exported.decisions].every(row => row.projectId === 'garden'));
  for (const excluded of ['Studio Secret', 'Unrelated private project', '/private/fixture-workspace', token]) {
    assert.ok(!response.stdout.includes(excluded), excluded);
  }
  assert.deepEqual(kernel.status('owner'), before);
  assert.equal(tableSize('outbox'), journalCount);
  assert.equal(tableSize('decisions'), decisionsCount);
  assert.equal(storage.db.isTransaction, false);
});

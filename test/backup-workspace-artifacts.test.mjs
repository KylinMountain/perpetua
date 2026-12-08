import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { EmployeeTeam } from '../dist/core/employee-team.js';
import { Governance } from '../dist/core/governance.js';
import { Storage } from '../dist/core/storage.js';
import { WorkspaceRegistry } from '../dist/core/workspace-registry.js';

const exec = promisify(execFile);
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'perpetua-backup-workspace-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataDirectory = join(dir, 'data'), workspace = join(dir, 'article');
  await mkdir(dataDirectory);
  await mkdir(workspace);
  const database = join(dataDirectory, 'employee.sqlite');
  const storage = await Storage.open(database);
  let open = true;
  const close = () => { if (open) { storage.close(); open = false; } };
  t.after(close);
  const g = new Governance(storage, { now: () => 1_000_000 });
  const team = new EmployeeTeam(storage.db, 'owner');
  team.initializeDefaults();
  assert.equal(g.command('owner', { version: 1, type: 'CreateProject', commandId: 'create-article', projectId: 'article',
    payload: { title: 'Article', workspace } }).verdict, 'allow');
  const registry = new WorkspaceRegistry(storage.db, 'owner', { dataDirectory });
  const cli = async (...args) => JSON.parse((await exec(process.execPath, ['dist/cli.js', 'employee', ...args],
    { env: { ...process.env, PERPETUA_EMPLOYEE_DB: database, PERPETUA_CONTROL_TOKEN: 'fixture-backup-token' } })).stdout);
  return { dir, dataDirectory, workspace, database, storage, close, registry, cli, team };
}

test('the CLI recovers retained registry output and the secretary answer after the source disk is gone', async t => {
  const f = await setup(t), { registry, team } = f;
  const bytes = Buffer.from('发布记录。'.repeat(55_000));
  const evidence = registry.saveArtifact({ operationId: 'topic-output', projectId: 'article', storage: 'registry',
    relativePath: 'topics/attempt/output.txt', content: bytes, mediaType: 'text/plain' });
  // An index into a separate user folder is not a request to include that folder's files.
  const external = registry.saveArtifact({ operationId: 'external-draft', projectId: 'article', storage: 'project',
    relativePath: 'private-draft.txt', content: 'only in the external folder' });
  const secretary = team.resolveRecipient({ role: 'secretary' });
  assert.equal(secretary.status, 'resolved');
  const employeeId = secretary.employeeId, cwd = registry.employeeHome(employeeId).path, taskRef = 'secretary:' + employeeId;
  await writeFile(join(cwd, 'native-history.log'), 'not a registered artifact');
  const prepared = registry.beginSession({ operationId: 'owner-message', scopeKind: 'owner', employeeId, taskRef, backend: 'dsh', cwd, contextDigest: 'a'.repeat(64) });
  assert.equal(prepared.status, 'ready', JSON.stringify(prepared));
  assert.equal(registry.markLaunching(prepared.session.id, { operationId: 'owner-message' }).status, 'ready');
  const answer = registry.saveArtifact({ operationId: 'answer', employeeId, taskRef, sessionRef: prepared.session.id, storage: 'employee',
    relativePath: 'session-history/' + prepared.session.id + '/output.txt', content: 'The saved reply.' });
  assert.equal(registry.finishSession(prepared.session.id, { operationId: 'owner-message', outcome: 'completed', outputRef: answer.id }).status, 'recorded');
  f.close();

  const bundle = join(f.dir, 'bundle'), restore = join(f.dir, 'fresh');
  const manifest = await f.cli('backup', bundle);
  assert.equal(manifest.version, 3);
  assert.equal(manifest.workspace.files.length, 2);
  // The source project, original data directory, and all native histories are unavailable to the restore.
  await Promise.all([rm(f.dataDirectory, { recursive: true }), rm(f.workspace, { recursive: true })]);
  assert.deepEqual(await f.cli('verify-backup', bundle), manifest);
  const receipt = await f.cli('restore-backup', bundle, restore);
  assert.equal(receipt.workspaceArtifactFileCount, 2);
  assert.equal(receipt.mode, 'frozen');
  const db = new DatabaseSync(join(restore, 'employee.sqlite'), { readOnly: true });
  t.after(() => db.close());
  const restored = new WorkspaceRegistry(db, 'owner', { dataDirectory: restore });
  const read = restored.readArtifact(evidence.id), reply = restored.readArtifact(answer.id);
  assert.equal(read.status, 'read');
  assert.equal(read.artifact.digest, evidence.digest);
  assert.equal(read.artifact.path, join(await realpath(restore), 'workspace-evidence', 'article', 'topics', 'attempt', 'output.txt'));
  assert.equal(read.content, bytes.toString());
  assert.equal(reply.status, 'read');
  assert.equal(reply.artifact.path, join(await realpath(restore), 'secretary', 'session-history', prepared.session.id, 'output.txt'));
  assert.equal(reply.content, 'The saved reply.');
  assert.notEqual(restored.readArtifact(external.id).status, 'read');
  await assert.rejects(readFile(join(dirname(dirname(dirname(reply.artifact.path))), 'native-history.log')), { code: 'ENOENT' });
  await assert.rejects(exec(process.execPath, ['dist/cli.js', 'employee', 'start', '0'], {
    env: { ...process.env, PERPETUA_EMPLOYEE_DB: join(restore, 'employee.sqlite'), PERPETUA_CONTROL_TOKEN: 'fixture-backup-token' },
  }), /frozen for reconciliation/);
});

test('verify rejects omitted or changed registry evidence and backup rejects a missing source file', async t => {
  const f = await setup(t);
  const evidence = f.registry.saveArtifact({ operationId: 'topic-output', projectId: 'article', storage: 'registry',
    relativePath: 'topics/output.txt', content: 'original' });
  const bundle = join(f.dir, 'bundle'), rejected = join(f.dir, 'bad-backup');
  f.close();
  const manifest = await f.cli('backup', bundle);
  const path = join(bundle, 'workspace-files', manifest.workspace.files[0].path);
  await writeFile(path, 'modified');
  await assert.rejects(f.cli('verify-backup', bundle), /digest mismatch/);
  await writeFile(path, 'original');
  const manifestFile = join(bundle, 'manifest.json');
  await writeFile(manifestFile, JSON.stringify({ ...manifest, workspace: { ...manifest.workspace, files: [] } }));
  await assert.rejects(f.cli('verify-backup', bundle), /workspace artifact inventory mismatch/);
  await writeFile(manifestFile, JSON.stringify(manifest));
  await unlink(path);
  await assert.rejects(f.cli('verify-backup', bundle), /ENOENT/);
  await unlink(evidence.path);
  await assert.rejects(f.cli('backup', rejected), /ENOENT/);
  await assert.rejects(readFile(join(rejected, 'manifest.json')), { code: 'ENOENT' });
});

test('backup does not follow a directory redirect out of the registered workspace', async t => {
  const f = await setup(t);
  const evidence = f.registry.saveArtifact({ operationId: 'topic-output', projectId: 'article', storage: 'registry',
    relativePath: 'topics/output.txt', content: 'original' });
  f.close();
  const outside = join(f.dir, 'not-evidence');
  await rename(dirname(evidence.path), outside);
  await symlink(outside, dirname(evidence.path), 'junction');
  await assert.rejects(f.cli('backup', join(f.dir, 'backup')), /Unsafe workspace artifact directory/);
});

test('retained rows sharing a physical copy survive while intentionally pruned files are not required', async t => {
  const f = await setup(t);
  // Exercise the retention schema independently of its originating change.
  f.storage.db.exec('ALTER TABLE workspace_artifacts ADD COLUMN pruned_at INTEGER');
  const save = (operationId, content) => f.registry.saveArtifact({ operationId, projectId: 'article', storage: 'registry',
    relativePath: operationId + '/contents.txt', content });
  const canonical = save('canonical', 'shared data'), alias = save('alias', 'shared data'), pruned = save('pruned', 'retired data');
  f.storage.db.prepare('UPDATE workspace_artifacts SET pruned_at=100 WHERE id IN (?,?)').run(canonical.id, pruned.id);
  f.storage.db.prepare('UPDATE workspace_artifacts SET path=? WHERE id=?').run(canonical.path, alias.id);
  await unlink(alias.path);
  await unlink(pruned.path);
  f.close();
  const bundle = join(f.dir, 'bundle'), restore = join(f.dir, 'restore');
  const manifest = await f.cli('backup', bundle);
  assert.deepEqual(manifest.workspace.files.map(file => file.path), ['workspace-evidence/article/canonical/contents.txt']);
  await f.cli('restore-backup', bundle, restore);
  const db = new DatabaseSync(join(restore, 'employee.sqlite'), { readOnly: true });
  t.after(() => db.close());
  const rows = db.prepare('SELECT path,pruned_at FROM workspace_artifacts WHERE id IN (?,?) ORDER BY pruned_at').all(alias.id, canonical.id);
  assert.equal(rows[0].path, rows[1].path);
  assert.equal(rows[0].pruned_at, null);
  assert.equal(rows[1].pruned_at, 100);
  assert.equal(await readFile(rows[0].path, 'utf8'), 'shared data');
});

test('indexed files in a reserved managed project restore separately from unindexed working files', async t => {
  const f = await setup(t);
  const configured = f.registry.configureProject({ projectId: 'article', kind: 'content', expectedVersion: 0 });
  assert.equal(configured.status, 'ready');
  const saved = f.registry.saveArtifact({ operationId: 'project-evidence', projectId: 'article',
    relativePath: 'draft-history/review.txt', content: 'The indexed review.' });
  await writeFile(join(configured.workspace.path, 'scratch.txt'), 'not indexed');
  f.close();
  const bundle = join(f.dir, 'bundle'), restore = join(f.dir, 'restore');
  await f.cli('backup', bundle);
  await rm(f.dataDirectory, { recursive: true });
  await f.cli('restore-backup', bundle, restore);
  const db = new DatabaseSync(join(restore, 'employee.sqlite'), { readOnly: true });
  t.after(() => db.close());
  const registry = new WorkspaceRegistry(db, 'owner', { dataDirectory: restore });
  const root = registry.projectDirectory('article');
  assert.equal(root.path, join(await realpath(restore), 'projects', 'article'));
  assert.equal(db.prepare("SELECT workspace FROM projects WHERE id='article'").get().workspace, root.path);
  assert.equal(registry.readArtifact(saved.id).content, 'The indexed review.');
  await assert.rejects(readFile(join(root.path, 'scratch.txt')), { code: 'ENOENT' });
});

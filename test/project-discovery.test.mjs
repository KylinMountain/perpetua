import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { discoveredProjects, discoverWorkspaces, displayRemote } from '../dist/core/project-discovery.js';
import { Storage } from '../dist/core/storage.js';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim();

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'perpetua-discovery-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const projects = join(root, 'projects');
  const app = join(projects, 'app');
  const notes = join(projects, 'notes');
  const solo = join(projects, 'solo');
  const scratch = join(root, 'scratch');
  for (const path of [scratch, home, app, join(app, 'src'), notes, solo, join(home, '.codex'), join(home, '.dsh', 'storages')]) mkdirSync(path, { recursive: true });
  git(app, 'init', '-q', '-b', 'main');
  git(app, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  git(app, 'remote', 'add', 'origin', 'https://user:secret@example.invalid/team/app.git');
  const worktree = join(root, 'app-review');
  git(app, 'worktree', 'add', '-q', worktree);

  const codex = new DatabaseSync(join(home, '.codex', 'state_5.sqlite'));
  codex.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT NOT NULL, updated_at INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0)');
  const thread = codex.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)');
  thread.run('a', app, 1_000, 0);
  thread.run('b', join(app, 'src'), 3_000, 0);
  thread.run('c', worktree, 2_000, 0);
  thread.run('d', notes, 9_000, 1);
  thread.run('e', join(root, 'missing'), 9_000, 0);
  thread.run('f', scratch, 9_000, 0);
  codex.close();

  const session = join(home, '.claude', 'projects', 'encoded-notes');
  mkdirSync(session, { recursive: true });
  writeFileSync(join(session, 'one.jsonl'), JSON.stringify({ type: 'summary' }) + '\n' + JSON.stringify({ cwd: notes, message: 'private text' }) + '\n');
  utimesSync(join(session, 'one.jsonl'), 5, 5);
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [notes]: {}, [projects]: {}, [join(root, 'gone')]: {} } }));

  writeFileSync(join(home, '.dsh', 'storages', 'workspace.json'), JSON.stringify({ tables: { workspaces: {
    w1: { path: solo, title: 'solo', sessionIds: ['s1', 's2'], updatedAt: new Date(7_000).toISOString() },
  } } }));
  writeFileSync(join(home, '.dsh', 'storages', 'session_projcache.json'), JSON.stringify({ tables: { sessions: {
    s1: { identity: { cwd: solo, createdAt: 6_000 } },
    s3: { identity: { cwd: app, createdAt: 4_000 } },
  } } }));
  return { home, app, notes, solo, options: { home, temporaryRoots: [scratch] } };
}

test('discovers workspaces from Codex, Claude Code and DSH session records', async t => {
  const { app, notes, solo, options } = fixture(t);
  const { workspaces, unavailable } = await discoverWorkspaces(options);
  assert.deepEqual(unavailable, []);
  // Codex records seconds, so the repository's latest activity is 3,000 s.
  assert.deepEqual(workspaces.map(item => item.workspace), [app, solo, notes]);
  const [repository, dsh, plain] = workspaces;
  assert.deepEqual(dsh.sources, [{ tool: 'dsh', sessions: 2, lastActiveAt: 7_000 }]);
  // The subdirectory and the linked worktree belong to the main checkout.
  assert.deepEqual(repository.sources, [
    { tool: 'codex', sessions: 3, lastActiveAt: 3_000_000 },
    { tool: 'dsh', sessions: 1, lastActiveAt: 4_000 },
  ]);
  assert.deepEqual(repository.git, { remote: 'https://example.invalid/team/app.git', branch: 'main' });
  assert.equal(plain.git, null);
  assert.deepEqual(plain.sources, [{ tool: 'claude', sessions: 1, lastActiveAt: 5_000 }]);
  assert.ok(!JSON.stringify(workspaces).includes('private text'));
});

test('reports missing tools instead of failing', async t => {
  const root = mkdtempSync(join(tmpdir(), 'perpetua-discovery-empty-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = await discoverWorkspaces({ home: root });
  assert.deepEqual(result.workspaces, []);
  assert.deepEqual(result.unavailable.map(item => [item.tool, item.reason]),
    [['codex', 'not_installed'], ['claude', 'not_installed'], ['dsh', 'not_installed']]);
});

test('assigns collision-free project IDs and strips remote credentials', () => {
  const item = (workspace, title) => ({ workspace, title, lastActiveAt: null, sources: [], git: null });
  const projects = discoveredProjects([item('/a/App', 'App'), item('/b/app', 'app'), item('/c/x', 'x'), item('/d/中文', '中文')],
    [{ id: 'app', workspace: '/elsewhere' }, { id: 'x', workspace: '/c/x' }]);
  assert.deepEqual(projects.map(project => [project.suggestedProjectId, project.registeredProjectId]),
    [['app-2', null], ['app-3', null], ['x', 'x'], [projects[3].suggestedProjectId, null]]);
  assert.match(projects[3].suggestedProjectId, /^project-[0-9a-f]{8}$/);
  assert.equal(displayRemote('https://u:p@host.invalid/r.git?token=1#x'), 'https://host.invalid/r.git');
  assert.equal(displayRemote('git@github.com:owner/repo.git'), 'git@github.com:owner/repo.git');
});

test('imports discovered workspaces as draft projects through the control API', async t => {
  const { app, notes, options } = fixture(t);
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const kernel = new Governance(storage, { now: () => 1_000 });
  const token = 'local-discovery-test-token';
  const server = controlServer(kernel, { ownerId: 'owner', token, discover: () => discoverWorkspaces(options) });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(done => server.close(done)));
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/v1/project-discovery`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  assert.equal((await fetch(base)).status, 401);
  const found = await (await fetch(base, { headers })).json();
  assert.deepEqual(found.projects.map(project => [project.suggestedProjectId, project.registeredProjectId]),
    [['app', null], ['solo', null], ['notes', null]]);

  const post = async workspaces => (await fetch(`${base}/import`, { method: 'POST', headers, body: JSON.stringify({ workspaces }) })).json();
  const first = await post([app, notes, '/not/discovered']);
  assert.deepEqual(first.results.map(result => [result.projectId, result.verdict, result.reason]), [
    ['app', 'allow', 'project_created'], ['notes', 'allow', 'project_created'], [undefined, 'deny', 'workspace_not_discovered'],
  ]);
  assert.deepEqual(kernel.status('owner').map(project => [project.id, project.state, project.workspace, project.title]),
    [['app', 'draft', app, 'app'], ['notes', 'draft', notes, 'notes']]);
  const again = await post([app]);
  assert.deepEqual(again.results.map(result => [result.projectId, result.reason]), [['app', 'workspace_already_registered']]);
  const after = await (await fetch(base, { headers })).json();
  assert.deepEqual(after.projects.map(project => project.registeredProjectId), ['app', null, 'notes']);
  const invalid = await fetch(`${base}/import`, { method: 'POST', headers, body: JSON.stringify({ workspaces: [] }) });
  assert.equal(invalid.status, 400);
});

test('reports discovery as unavailable when the daemon has no discoverer', async t => {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const server = controlServer(new Governance(storage, { now: () => 1 }), { ownerId: 'owner', token: 'local-discovery-test-token' });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(done => server.close(done)));
  await once(server, 'listening');
  const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/project-discovery`,
    { headers: { Authorization: 'Bearer local-discovery-test-token' } });
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'discovery_unavailable' });
});

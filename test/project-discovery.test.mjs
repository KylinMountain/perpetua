import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { continuation, discoveredProjects, discoverWorkspaces, displayRemote } from '../dist/core/project-discovery.js';
import { RootProjects } from '../dist/core/project-roots.js';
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
  codex.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT NOT NULL, updated_at INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT 'vscode', thread_source TEXT)`);
  const thread = codex.prepare('INSERT INTO threads (id, cwd, updated_at, archived) VALUES (?, ?, ?, ?)');
  codex.prepare(`INSERT INTO threads (id, cwd, updated_at, archived, title, source, thread_source) VALUES
    ('guardian', ?, 9000, 0, 'Guardian review', '{"subagent":{"other":"guardian"}}', 'guardian_review'),
    ('spawned', ?, 9000, 0, 'Explorer', 'vscode', 'subagent')`).run(app, app);
  thread.run('a', app, 1_000, 0);
  thread.run('b', join(app, 'src'), 3_000, 0);
  thread.run('c', worktree, 2_000, 0);
  thread.run('d', notes, 9_000, 1);
  thread.run('e', join(root, 'missing'), 9_000, 0);
  thread.run('f', scratch, 9_000, 0);
  codex.prepare(`UPDATE threads SET title='Fix the build' WHERE id='b'`).run();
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
  return { root, home, projects, app, notes, solo, worktree, options: { home, temporaryRoots: [scratch] } };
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
  // Each session keeps the directory it was started in, so it can be resumed there.
  assert.deepEqual(repository.sessions[0], { tool: 'codex', sessionId: 'b', title: 'Fix the build', lastActiveAt: 3_000_000, path: join(app, 'src') });
  assert.ok(!repository.sessions.some(item => ['guardian', 'spawned'].includes(item.sessionId)));
  assert.equal(plain.git, null);
  assert.deepEqual(plain.sources, [{ tool: 'claude', sessions: 1, lastActiveAt: 5_000 }]);
  assert.ok(!JSON.stringify(workspaces).includes('private text'));
});

test("sessions in Perpetua's own data directory never suggest a project, while registered projects there stay listed", async t => {
  const { solo, notes, projects, options } = fixture(t);
  const listed = await discoverWorkspaces({ ...options, dataDirectory: projects, projects: [notes] });
  assert.ok(!listed.workspaces.some(item => item.workspace === solo), 'a secretary or employee home is not a project');
  assert.ok(listed.workspaces.some(item => item.workspace === notes), 'a registered managed project is still listed');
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
  const item = (workspace, title) => ({ workspace, title, lastActiveAt: null, sources: [], sessions: [], git: null });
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

test('treats each child of a project root as a project and attaches sessions by physical path', async t => {
  const { root, home, projects, app, notes, solo, options } = fixture(t);
  const org = join(projects, 'org');
  const service = join(org, 'service');
  const docs = join(projects, 'docs');
  const elsewhere = join(root, 'elsewhere');
  for (const path of [service, docs, elsewhere, join(projects, '.hidden'), join(projects, 'node_modules')]) mkdirSync(path, { recursive: true });
  git(service, 'init', '-q', '-b', 'trunk');
  const codex = new DatabaseSync(join(home, '.codex', 'state_5.sqlite'));
  codex.prepare('INSERT INTO threads (id, cwd, updated_at, archived) VALUES (?, ?, ?, ?)').run('g', elsewhere, 8_000, 0);
  codex.prepare('INSERT INTO threads (id, cwd, updated_at, archived) VALUES (?, ?, ?, ?)').run('h', join(service, 'pkg'), 1, 0);
  codex.close();
  mkdirSync(join(service, 'pkg'));
  const result = await discoverWorkspaces({ ...options, roots: [projects, join(root, 'absent')] });
  assert.deepEqual(result.missingRoots, [join(root, 'absent')]);
  assert.equal(result.sessionsOutsideRoots, 1);
  assert.deepEqual(result.workspaces.map(item => item.workspace).sort(), [app, docs, notes, service, solo].sort());
  const byPath = Object.fromEntries(result.workspaces.map(item => [item.workspace, item]));
  // The linked worktree lies outside the roots, so it falls back to its main checkout.
  assert.deepEqual(byPath[app].sessions.map(item => item.sessionId), ['b', 'c', 'a', 's3']);
  assert.deepEqual(byPath[service].sessions.map(item => [item.tool, item.sessionId]), [['codex', 'h']]);
  assert.deepEqual(byPath[service].git, { remote: null, branch: 'trunk' });
  assert.deepEqual(byPath[docs].sessions, []);
  assert.deepEqual(byPath[docs].sources, []);
});

test('continues a pinned or recent session and starts a new one after the reuse window', () => {
  const day = 86_400_000;
  const sessions = [
    { tool: 'claude', sessionId: 'new', title: 'Latest', lastActiveAt: 10 * day },
    { tool: 'codex', sessionId: 'old', title: null, lastActiveAt: 2 * day },
  ];
  assert.deepEqual(continuation(sessions, undefined, 7 * day, 12 * day),
    { mode: 'resume', reason: 'recent', tool: 'claude', sessionId: 'new', lastActiveAt: 10 * day });
  assert.deepEqual(continuation(sessions, undefined, 7 * day, 18 * day), { mode: 'new', reason: 'stale', lastActiveAt: 10 * day });
  assert.deepEqual(continuation(sessions, { projectId: 'p', tool: 'codex', sessionId: 'old' }, 7 * day, 30 * day),
    { mode: 'resume', reason: 'pinned', tool: 'codex', sessionId: 'old', lastActiveAt: 2 * day });
  // A pin whose session is gone falls back to the age rule and is reported.
  assert.deepEqual(continuation(sessions, { projectId: 'p', tool: 'dsh', sessionId: 'gone' }, 7 * day, 12 * day),
    { mode: 'resume', reason: 'recent', tool: 'claude', sessionId: 'new', lastActiveAt: 10 * day, missingPin: { tool: 'dsh', sessionId: 'gone' } });
  assert.deepEqual(continuation(sessions, { projectId: 'p', tool: 'dsh', sessionId: 'gone' }, 7 * day, 30 * day),
    { mode: 'new', reason: 'stale', lastActiveAt: 10 * day, missingPin: { tool: 'dsh', sessionId: 'gone' } });
  assert.deepEqual(continuation([], undefined, 7 * day, 0), { mode: 'new', reason: 'no_sessions', lastActiveAt: null });
});

test('stores project roots, the reuse window and session pins through the control API', async t => {
  const { projects, app, options } = fixture(t);
  const path = join(projects, '..', 'employee.sqlite');
  let storage = await Storage.open(path);
  let now = 3_000_000 + 86_400_000;
  const start = async () => {
    const kernel = new Governance(storage, { now: () => now });
    const server = controlServer(kernel, { ownerId: 'owner', token: 'local-discovery-test-token', now: () => now,
      discover: roots => discoverWorkspaces({ ...options, roots }) });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { kernel, server, base: `http://127.0.0.1:${server.address().port}/v1` };
  };
  let { kernel, server, base } = await start();
  const headers = { Authorization: 'Bearer local-discovery-test-token', 'Content-Type': 'application/json' };
  const get = async route => (await fetch(`${base}/${route}`, { headers })).json();
  const post = (route, body) => fetch(`${base}/${route}`, { method: 'POST', headers, body: JSON.stringify(body) });

  assert.deepEqual(await get('workspace-settings'), { roots: [], sessionReuseMaxAgeMs: 7 * 86_400_000, version: 0 });
  const saved = await post('workspace-settings', { expectedVersion: 0, roots: [projects + '/', projects], sessionReuseMaxAgeMs: 86_400_000 });
  assert.deepEqual(await saved.json(), { roots: [projects], sessionReuseMaxAgeMs: 86_400_000, version: 1, imported: [] });
  assert.equal((await post('workspace-settings', { expectedVersion: 0, roots: [], sessionReuseMaxAgeMs: 86_400_000 })).status, 409);
  assert.equal((await post('workspace-settings', { expectedVersion: 1, roots: ['relative'], sessionReuseMaxAgeMs: 86_400_000 })).status, 400);

  let found = await get('project-discovery');
  assert.equal(found.settings.version, 1);
  const project = () => found.projects.find(item => item.workspace === app);
  assert.deepEqual(project().continuation, { mode: 'resume', reason: 'recent', tool: 'codex', sessionId: 'b', lastActiveAt: 3_000_000 });
  now += 86_400_000;
  found = await get('project-discovery');
  assert.deepEqual(project().continuation, { mode: 'new', reason: 'stale', lastActiveAt: 3_000_000 });

  assert.equal((await post('projects/app/session-pin', { pin: { tool: 'codex', sessionId: 'a' } })).status, 404);
  await post('project-discovery/import', { workspaces: [app] });
  assert.equal((await post('projects/app/session-pin', { pin: { tool: 'codex', sessionId: 'a' } })).status, 200);
  assert.equal((await post('projects/app/session-pin', { pin: { tool: 'other', sessionId: 'a' } })).status, 400);
  // Settings and pins survive a restart.
  await new Promise(done => server.close(done));
  storage.close();
  storage = await Storage.open(path);
  t.after(() => storage.close());
  ({ kernel, server, base } = await start());
  t.after(() => new Promise(done => server.close(done)));
  found = await get('project-discovery');
  assert.deepEqual(project().continuation, { mode: 'resume', reason: 'pinned', tool: 'codex', sessionId: 'a', lastActiveAt: 1_000_000 });
  assert.equal((await post('projects/app/session-pin', { pin: null })).status, 200);
  found = await get('project-discovery');
  assert.equal(project().continuation.reason, 'stale');
  assert.deepEqual(kernel.events('owner', 0).map(event => event.type).filter(type => type.startsWith('project.session')),
    ['project.session_pinned', 'project.session_unpinned']);
});

test('attaches agent worktree sessions to their main checkout and dates DSH sessions by their own files', async t => {
  const { home, app, solo, options } = fixture(t);
  const agentWorktree = join(home, '.codex', 'worktrees', 'review', 'app');
  mkdirSync(dirname(agentWorktree), { recursive: true });
  git(app, 'worktree', 'add', '-q', agentWorktree);
  const codex = new DatabaseSync(join(home, '.codex', 'state_5.sqlite'));
  codex.prepare('INSERT INTO threads (id, cwd, updated_at, archived) VALUES (?, ?, ?, ?)').run('agent', agentWorktree, 4_000, 0);
  codex.close();
  const session = join(home, '.dsh', 'sessions', 'encoded-solo', 's2');
  mkdirSync(session, { recursive: true });
  writeFileSync(join(session, 'events.jsonl'), '{}\n');
  utimesSync(join(session, 'events.jsonl'), 50, 50);
  utimesSync(session, 20, 20);
  for (const roots of [undefined, [dirname(app)]]) {
    const { workspaces } = await discoverWorkspaces({ ...options, roots });
    const byPath = Object.fromEntries(workspaces.map(item => [item.workspace, item]));
    assert.deepEqual(byPath[app].sessions[0], { tool: 'codex', sessionId: 'agent', title: null, lastActiveAt: 4_000_000, path: agentWorktree });
    // s2 has no cache entry; it is dated by its own files, and s1 by its creation time, not the workspace update.
    assert.deepEqual(byPath[solo].sessions.map(item => [item.sessionId, item.lastActiveAt]), [['s2', 50_000], ['s1', 6_000]]);
  }
});

test('reads DSH sessions that only exist as session files, without their internal threads', async t => {
  const { home, app, notes, solo, options } = fixture(t);
  const write = (folder, sessionId, file, cwd, createdAt) => {
    const directory = join(home, '.dsh', 'sessions', folder, sessionId);
    mkdirSync(directory, { recursive: true });
    const lines = [JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt, cwd }),
      ...Array.from({ length: 2_000 }, (_, index) => JSON.stringify({ type: 'message', text: 'private text ' + index }))];
    writeFileSync(join(directory, file), zstdCompressSync(Buffer.from(lines.join('\n') + '\n')));
    utimesSync(join(directory, file), createdAt / 1_000, createdAt / 1_000);
    utimesSync(directory, createdAt / 1_000, createdAt / 1_000);
  };
  write('--notes--', 'session-11111111-1111-4111-8111-111111111111', 'session.v4.jsonl.zstd', notes, 8_000);
  write('--notes--', '22222222-2222-4222-8222-222222222222', 'session.jsonl.zstd', notes, 6_000);
  write('--notes--', 'court-war-33333333-3333-4333-8333-333333333333', 'session.jsonl.zstd', notes, 9_000);
  write('--app--', 'session-44444444-4444-4444-8444-444444444444', 'session.v3.jsonl.zstd', join(app, 'src'), 5_000);
  // s1 is listed in the workspace table already, so its file must not count it twice.
  write('--solo--', 's1', 'session.v4.jsonl.zstd', solo, 6_000);
  mkdirSync(join(home, '.dsh', 'sessions', '--notes--', 'session-55555555-5555-4555-8555-555555555555'), { recursive: true });
  const { workspaces, unavailable } = await discoverWorkspaces(options);
  assert.deepEqual(unavailable, []);
  const byPath = Object.fromEntries(workspaces.map(item => [item.workspace, item]));
  assert.deepEqual(byPath[notes].sessions.filter(item => item.tool === 'dsh').map(item => [item.sessionId, item.lastActiveAt]),
    [['session-11111111-1111-4111-8111-111111111111', 8_000], ['22222222-2222-4222-8222-222222222222', 6_000]]);
  assert.ok(byPath[app].sessions.some(item => item.sessionId === 'session-44444444-4444-4444-8444-444444444444'));
  assert.equal(byPath[solo].sessions.filter(item => item.sessionId === 's1').length, 1);
  assert.ok(!JSON.stringify(workspaces).includes('private text'));
});

test('keeps readable records when one record file is damaged', async t => {
  const { home, notes, solo, options } = fixture(t);
  writeFileSync(join(home, '.claude.json'), '{"projects":');
  writeFileSync(join(home, '.dsh', 'storages', 'session_projcache.json'), 'not json');
  const { workspaces, unavailable } = await discoverWorkspaces(options);
  assert.deepEqual(unavailable, [{ tool: 'claude', reason: 'partially_unreadable' }, { tool: 'dsh', reason: 'partially_unreadable' }]);
  const byPath = Object.fromEntries(workspaces.map(item => [item.workspace, item]));
  assert.deepEqual(byPath[notes].sessions.map(item => item.sessionId), ['one']);
  assert.deepEqual(byPath[solo].sessions.map(item => item.sessionId).sort(), ['s1', 's2']);
});

test('lists registered projects outside the roots and imports the project ID the owner saw', async t => {
  const { root, app, notes, options } = fixture(t);
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const kernel = new Governance(storage, { now: () => 1_000 });
  const server = controlServer(kernel, { ownerId: 'owner', token: 'local-discovery-test-token', now: () => 1_000,
    discover: (roots, projects) => discoverWorkspaces({ ...options, roots, projects }) });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(done => server.close(done)));
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  const headers = { Authorization: 'Bearer local-discovery-test-token', 'Content-Type': 'application/json' };
  const post = async (route, body) => (await fetch(`${base}/${route}`, { method: 'POST', headers, body: JSON.stringify(body) })).json();
  const imported = await post('project-discovery/import', { workspaces: [{ workspace: notes, projectId: 'my-notes' }, app] });
  assert.deepEqual(imported.results.map(item => [item.projectId, item.reason]), [['my-notes', 'project_created'], ['app', 'project_created']]);
  await post('projects/my-notes/session-pin', { pin: { tool: 'claude', sessionId: 'one' } });
  const elsewhere = join(root, 'other-root');
  mkdirSync(join(elsewhere, 'tool'), { recursive: true });
  await post('workspace-settings', { expectedVersion: 0, roots: [elsewhere], sessionReuseMaxAgeMs: 86_400_000 });
  const found = await (await fetch(`${base}/project-discovery`, { headers })).json();
  const byPath = Object.fromEntries(found.projects.map(item => [item.workspace, item]));
  assert.deepEqual(Object.keys(byPath).sort(), [app, notes, join(elsewhere, 'tool')].sort());
  assert.equal(byPath[notes].registeredProjectId, 'my-notes');
  assert.equal(byPath[notes].continuation.reason, 'pinned');
  assert.deepEqual(byPath[app].sessions.map(item => item.sessionId), ['b', 'c', 'a', 's3']);
});

test('directories under a project root become draft projects without an import step', async t => {
  const { root, projects, app, notes, solo, options } = fixture(t);
  // A linked worktree inside the root belongs to its main checkout and is not a project of its own.
  git(app, 'worktree', 'add', '-q', join(projects, 'app-feature'));
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  let now = 10_000_000;
  const kernel = new Governance(storage, { now: () => now });
  const discover = (roots, registered) => discoverWorkspaces({ ...options, roots, projects: registered });
  const rootProjects = new RootProjects(kernel, 'owner', discover, () => now);
  const server = controlServer(kernel, { ownerId: 'owner', token: 'local-discovery-test-token', discover, rootProjects });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(done => server.close(done)));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  const headers = { Authorization: 'Bearer local-discovery-test-token', 'Content-Type': 'application/json' };

  assert.equal(await rootProjects.due(), false, 'nothing to do without roots');
  const saved = await (await fetch(`${base}/workspace-settings`, { method: 'POST', headers,
    body: JSON.stringify({ expectedVersion: 0, roots: [projects], sessionReuseMaxAgeMs: 86_400_000 }) })).json();
  assert.deepEqual(saved.imported.sort(), ['app', 'notes', 'solo']);
  const workspaces = () => kernel.projectWorkspaces('owner').map(item => item.workspace).sort();
  assert.deepEqual(workspaces(), [app, notes, solo].sort());
  assert.deepEqual(kernel.status('owner').map(project => project.state), ['draft', 'draft', 'draft']);

  // Stopping a project keeps it registered, so the next scan does not bring it back; a new directory is picked up.
  assert.equal(kernel.command('owner', { version: 1, projectId: 'notes', commandId: 'stop-notes', expectedVersion: kernel.status('owner')
    .find(project => project.id === 'notes').version, type: 'RecordProjectDirective', payload: { kind: 'stop', payload: {} } }).verdict, 'allow');
  const docs = join(projects, 'docs');
  mkdirSync(docs);
  assert.equal(await rootProjects.due(), false, 'rescans at most hourly');
  now += 3_600_000;
  assert.equal(await rootProjects.due(), true);
  assert.deepEqual(workspaces(), [app, docs, notes, solo].sort());
  assert.ok(!workspaces().includes(join(root, 'scratch')));
});

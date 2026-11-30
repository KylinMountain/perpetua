import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Store } from '../dist/store.js';
import { configuredAdapters } from '../dist/adapter.js';
import { Runner } from '../dist/runner.js';

const digest = value => createHash('sha256').update(value).digest('hex');
const realNow = Date.now;
const task = (id, options = {}) => ({
  id, projectId: 'project', goal: 'Verify execution', prompt: 'exact bytes',
  evidencePath: id + '.txt', expectedSha256: digest('exact bytes'), adapter: 'fake', reserveUnits: 2,
  ...options,
});

function setup(t, clock) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'perpetual-test-')));
  const db = join(root, 'state.sqlite');
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const store = new Store(db, clock);
  store.addProject('project', workspace, 10);
  t.after(() => { store.close(); rmSync(root, {recursive: true, force: true}); });
  return {root, db, workspace, store};
}

test('duplicate event preserves the same task and cannot overwrite approved parameters', async t => {
  const {store} = setup(t);
  assert.equal(store.submit('user', 'one', task('a')), 'a');
  assert.equal(store.submit('user', 'one', task('a')), 'a');
  assert.throws(() => store.submit('user', 'one', task('a', {prompt: 'different'})), /Conflicting/);
  assert.equal(store.claim('worker', ['fake']), undefined);
  store.authorize('a', realNow() + 60_000);
  await new Runner(store, configuredAdapters({})).once(new AbortController().signal);
  assert.equal(store.task('a').status, 'completed');
  const finished = store.events().find(event => event.kind === 'dispatch.finished');
  assert.equal(JSON.parse(finished.detail).proof.sha256, digest('exact bytes'));
});

test('approval is rechecked after a policy change and a due task survives restart', async t => {
  let time = 100;
  const {store, db} = setup(t, () => time);
  store.submit('timer', 'future', task('future', {dueAt: 200}));
  store.authorize('future', 300);
  assert.equal(store.claim('one', ['fake']), undefined);
  time = 201;
  store.setProjectPause('project', true);
  store.setProjectPause('project', false);
  const reopened = new Store(db, () => time);
  try {
    assert.equal(reopened.claim('two', ['fake']), undefined);
    assert.equal(reopened.task('future').status, 'blocked');
    reopened.authorize('future', 500);
    await new Runner(reopened, configuredAdapters({})).once(new AbortController().signal);
    assert.equal(reopened.task('future').status, 'completed');
  } finally {
    reopened.close();
  }
});

test('two claimers share a portfolio budget and stale owners cannot release an unknown reservation', t => {
  let time = 100;
  const {store, db, root} = setup(t, () => time);
  const otherWorkspace = join(root, 'other');
  mkdirSync(otherWorkspace);
  store.addProject('other', otherWorkspace, 10);
  store.setPortfolioBudget(6);
  store.submit('user', 'a', task('a', {reserveUnits: 6}));
  store.submit('user', 'b', task('b', {projectId: 'other', reserveUnits: 6}));
  store.authorize('a', 80_000);
  store.authorize('b', 80_000);
  const other = new Store(db, () => time);
  try {
    const active = store.claim('first', ['fake']);
    assert.equal(active.taskId, 'a');
    assert.equal(other.claim('second', ['fake']), undefined);
    assert.equal(other.task('b').status, 'blocked');
    time = active.leaseUntil;
    other.recover();
    assert.equal(other.task('a').status, 'unknown');
    assert.equal(store.finish(active, {status: 'failed', usedUnits: 0, detail: 'stale'}), false);
    assert.equal(other.report().portfolio.committedUnits, 6);
    assert.throws(() => other.retry('a', 'a2', 'fake', 2), /settled/);
    assert.throws(() => other.authorize('a', 80_000), /current state/);
    other.reconcile(active.id, 0, 'Provider confirmed no execution');
    other.authorize('b', 80_000);
    assert.equal(other.claim('second', ['fake']).taskId, 'b');
  } finally {
    other.close();
  }
});

test('plans wait for verified prerequisites and failed runs can be retried through another adapter', async t => {
  const {store, workspace} = setup(t);
  const input = [
    task('a', {adapter: 'codex', evidencePath: 'proof.txt', expectedSha256: digest('from acp')}),
    task('b', {after: ['a']}),
  ];
  assert.deepEqual(store.submitPlan('user', 'plan', input), ['a', 'b']);
  assert.deepEqual(store.submitPlan('user', 'plan', input), ['a', 'b']);
  assert.throws(() => store.submitPlan('user', 'different', input.toReversed()), /dependencies listed/);
  for (const id of ['a','b']) store.authorize(id, realNow() + 60_000);
  const adapters = configuredAdapters({PERPETUAL_ACP_BIN: fileURLToPath(new URL('./fixtures/acp.mjs', import.meta.url))});
  adapters.set('codex', {execute: async () => ({status: 'failed', usedUnits: 0, detail: 'fixture failure'})});
  const runner = new Runner(store, adapters);
  const signal = new AbortController().signal;
  assert(await runner.once(signal));
  assert.equal(store.task('a').status, 'failed');
  assert.equal(await runner.once(signal), false);
  store.retry('a', 'a2', 'acp', 2);
  store.authorize('a2', realNow() + 60_000);
  assert(await runner.once(signal));
  assert.equal(store.task('a2').status, 'completed');
  assert(await runner.once(signal));
  assert.equal(store.task('b').status, 'completed');
  assert.equal(basename(workspace), 'workspace');
});

test('pre-existing output, symlink and mismatched bytes cannot complete a task', async t => {
  const {store, workspace, root} = setup(t);
  writeFileSync(join(workspace, 'existing.txt'), 'exact bytes');
  mkdirSync(join(root, 'outside'));
  symlinkSync(join(root, 'outside'), join(workspace, 'link'), 'junction');
  const entries = [task('existing'), task('symlink', {evidencePath: 'link/file.txt'}), task('wrong', {prompt: 'other bytes'})];
  const runner = new Runner(store, configuredAdapters({}));
  for (const entry of entries) {
    store.submit('user', entry.id, entry);
    store.authorize(entry.id, realNow() + 60_000);
    assert(await runner.once(new AbortController().signal));
    assert.equal(store.task(entry.id).status, 'failed');
  }
});

test('cancel and expiry fence completion, and periodic reports are emitted once after restart', t => {
  let time = 100;
  const {store, db} = setup(t, () => time);
  store.submit('user', 'one', task('a'));
  store.authorize('a', 10_000);
  const dispatch = store.claim('worker', ['fake']);
  store.cancel('a');
  assert.equal(store.observe(dispatch), 'cancel');
  store.finish(dispatch, {status: 'succeeded', usedUnits: 0, detail: 'late'}, {path: 'a.txt', sha256: digest('exact bytes')});
  assert.equal(store.task('a').status, 'cancelled');
  store.scheduleReports(1000);
  time = 2100;
  const reopened = new Store(db, () => time);
  try {
    reopened.reportIfDue();
    store.reportIfDue();
    assert.equal(store.events().filter(e => e.kind === 'report.generated').length, 1);
  } finally {
    reopened.close();
  }
});

test('independent daemon authorizes the HTTP dashboard, runs after client disconnect, and restarts', {timeout: 20_000}, async t => {
  const {db, store} = setup(t);
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const token = 'a-test-dashboard-token-of-adequate-length';
  const env = {...process.env, PERPETUAL_DB: db, PERPETUAL_API_TOKEN: token, PERPETUAL_WORKERS: '2'};
  async function startDaemon() {
    const child = spawn(process.execPath, [cli, 'daemon', '0'], {env, stdio: ['ignore','pipe','inherit']});
    const lines = createInterface({input: child.stdout});
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await once(child, 'exit');
      }
    });
    const started = await Promise.race([
      once(lines, 'line').then(([line]) => JSON.parse(line)),
      once(child, 'exit').then(([code]) => {throw new Error('Daemon exited ' + code);}),
    ]);
    lines.close();
    return {child, url: `http://127.0.0.1:${started.address.port}`};
  }
  const {child, url} = await startDaemon();
  const headers = {Authorization: 'Bearer ' + token};
  assert.equal((await fetch(url + '/api/report')).status, 401);
  assert.match(await (await fetch(url)).text(), /Perpetual/);
  assert.deepEqual((await (await fetch(url + '/api/report', {headers})).json()).tasks, []);
  store.submit('user', 'after-client', task('after-client'));
  execFileSync(process.execPath, [cli, 'authorize', 'after-client', '60'], {env});
  for (let index = 0; index < 50 && store.task('after-client').status !== 'completed'; index++) await sleep(50);
  assert.equal(store.task('after-client').status, 'completed');
  const exiting = once(child, 'exit');
  child.kill('SIGTERM');
  assert.deepEqual(await exiting, [0, null]);
  const restarted = await startDaemon();
  const report = await (await fetch(restarted.url + '/api/report', {headers})).json();
  assert.equal(report.tasks[0].status, 'completed');
});

test('an abruptly killed worker leaves a durable unknown dispatch for reconciliation', {timeout: 10_000}, async t => {
  let time = 100;
  const {db, store} = setup(t, () => time);
  store.submit('user', 'kill', task('kill'));
  store.authorize('kill', 60_000);
  const source = `
    import { Store } from ${JSON.stringify(new URL('../dist/store.js', import.meta.url).href)};
    const store = new Store(process.argv[1], () => 100);
    const run = store.claim('crash-worker', ['fake']);
    store.recordSession(run, 'crash-test-session');
    console.log(JSON.stringify(run));
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['--input-type=module','-e',source,db], {stdio: ['ignore','pipe','inherit']});
  const lines = createInterface({input: child.stdout});
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const [line] = await Promise.race([once(lines,'line'), exited.then(() => {throw new Error('Worker exited early');})]);
  const run = JSON.parse(line);
  lines.close();
  child.kill('SIGKILL');
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  time = run.leaseUntil + 1;
  const reopened = new Store(db, () => time);
  try {
    assert.equal(reopened.claim('replacement', ['fake']), undefined);
    assert.equal(reopened.task('kill').status, 'unknown');
    assert.equal(reopened.report().dispatches[0].sessionRef, 'crash-test-session');
    assert.equal(reopened.report().portfolio.committedUnits, 2);
  } finally {
    reopened.close();
  }
});

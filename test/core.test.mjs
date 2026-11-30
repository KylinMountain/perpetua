import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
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

test('ACP cancellation reaches the agent and preserves the unresolved reservation', {timeout: 10_000}, async t => {
  const {store, workspace} = setup(t);
  store.submit('user','cancel-acp',task('cancel-acp',{adapter:'acp',prompt:'Hold for ACP cancellation'}));
  store.authorize('cancel-acp',realNow()+60_000);
  const adapters = configuredAdapters({PERPETUAL_ACP_BIN:fileURLToPath(new URL('./fixtures/acp.mjs',import.meta.url))});
  const controller = new AbortController();
  const running = new Runner(store, adapters).once(controller.signal);
  try {
    for (let i=0;i<100 && !existsSync(join(workspace,'ready.txt'));i++) await sleep(20);
    assert(existsSync(join(workspace,'ready.txt')));
  } finally {
    controller.abort();
    await running;
  }
  assert.equal(readFileSync(join(workspace,'cancelled.txt'),'utf8'),'session/cancel');
  assert.equal(store.task('cancel-acp').status,'unknown');
  assert.equal(store.report().projects[0].committedUnits,2);
  assert.equal(store.report().dispatches[0].sessionRef,'fixture-session');
});

for (const [adapter, variable] of [
  ['codex-acp', 'PERPETUAL_CODEX_ACP_BIN'],
  ['claude-acp', 'PERPETUAL_CLAUDE_ACP_BIN'],
]) {
  test(`${adapter} dispatch uses the approved ACP backend and records its session`, async t => {
    const {store} = setup(t);
    store.submit('user', adapter, task(adapter, {
      adapter, evidencePath: 'proof.txt', expectedSha256: digest('from acp'),
    }));
    store.authorize(adapter, realNow() + 60_000);
    const fixture = fileURLToPath(new URL('./fixtures/acp.mjs', import.meta.url));
    const legacy = adapter.replace('-acp', '');
    const adapters = configuredAdapters({[variable]: fixture});
    assert.equal(adapters.has(legacy), false);
    assert.equal(await new Runner(store, adapters).once(new AbortController().signal), true);
    assert.equal(store.task(adapter).status, 'completed');
    const [dispatch] = store.report().dispatches;
    assert.equal(dispatch.adapter, adapter);
    assert.equal(dispatch.sessionRef, 'fixture-session');
  });
}

test('dispatch settlement uses the persisted task and reservation even if the worker snapshot differs', t => {
  const {store} = setup(t);
  store.submit('user', 'active', task('active', {reserveUnits: 6}));
  store.submit('user', 'other', task('other'));
  store.authorize('active', realNow() + 60_000);
  const dispatch = store.claim('worker', ['fake']);
  const stale = {...dispatch, taskId: 'other', reserveUnits: 0};

  assert.equal(store.observe(stale), 'owned');
  assert.equal(store.finish(stale, {status:'failed', usedUnits:null, detail:'No authoritative usage yet'}), true);
  assert.equal(store.task('active').status, 'failed');
  assert.equal(store.task('other').status, 'proposed');
  assert.equal(store.report().projects[0].committedUnits, 6);
  assert.equal(store.finish(dispatch, {status:'failed', usedUnits:0, detail:'Repeated settlement'}), false);
});

test('task parsing preserves legacy defaults and rejects malformed proposals', t => {
  const {store} = setup(t);
  assert.equal(store.submit('user','defaults',task('defaults')), 'defaults');
  assert.equal(store.submit('user','defaults',task('defaults',{timeoutMs:null,dueAt:null,ignored:true})), 'defaults');
  assert.equal(store.task('defaults').timeoutMs,60_000);
  assert.throws(() => store.submit('user','bad-path',task('bad-path',{evidencePath:'../proof.txt'})), /evidencePath/);
  assert.throws(() => store.submit('user','bad-units',task('bad-units',{reserveUnits:0.5})), /reserveUnits/);
});

test('duplicate event preserves the same task and cannot overwrite approved parameters', async t => {
  const {store} = setup(t);
  assert.equal(store.submit('user', 'one', task('a')), 'a');
  assert.equal(store.submit('user', 'one', task('a')), 'a');
  assert.throws(() => store.submit('user', 'one', task('a', {prompt: 'different'})), /Conflicting/);
  assert.equal(store.claim('worker', ['fake']), undefined);
  store.authorize('a', realNow() + 60_000);
  await new Runner(store, configuredAdapters()).once(new AbortController().signal);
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
    await new Runner(reopened, configuredAdapters()).once(new AbortController().signal);
    assert.equal(reopened.task('future').status, 'completed');
  } finally {
    reopened.close();
  }
});

test('workers cannot claim the same or nested workspaces, including across store connections', t => {
  let time = 100;
  const {store, db, workspace} = setup(t, () => time);
  const nested = join(workspace, 'nested');
  mkdirSync(nested);
  store.addProject('nested', nested, 10);
  for (const [id, projectId] of [['a','project'],['b','nested']]) {
    store.submit('user', id, task(id, {projectId, reserveUnits: 6}));
    store.authorize(id, 80_000);
  }
  const other = new Store(db, () => time);
  try {
    const active = store.claim('first', ['fake']);
    assert.equal(active.taskId, 'a');
    assert.equal(other.claim('second', ['fake']), undefined);
    time = active.leaseUntil;
    other.recover();
    assert.equal(other.task('a').status, 'unknown');
    assert.equal(other.claim('second', ['fake']), undefined);
    assert.equal(store.finish(active, {status:'failed',usedUnits:0,detail:'stale'}), false);
    assert.equal(other.report().projects.find(project => project.id === 'project').committedUnits, 6);
    other.reconcile(active.id, 0, 'Confirmed no external execution');
    assert.equal(other.claim('second', ['fake']).taskId, 'b');
  } finally {
    other.close();
  }
});

test('completed or failed runs count known costs toward the project budget', t => {
  const {store} = setup(t);
  store.submit('user', 'a', task('a', {reserveUnits:7}));
  store.authorize('a', realNow() + 60_000);
  const dispatch = store.claim('worker', ['fake']);
  assert.equal(store.report().projects[0].committedUnits,7);
  store.finish(dispatch, {status:'failed',usedUnits:7,detail:'fixture cost'});
  store.submit('user', 'b', task('b', {reserveUnits:4}));
  store.authorize('b', realNow() + 60_000);
  assert.equal(store.claim('worker', ['fake']), undefined);
  assert.equal(store.task('b').status, 'blocked');
  assert.equal(store.report().projects[0].committedUnits,7);
});

test('pre-existing output, symlink and mismatched bytes cannot complete a task', async t => {
  const {store, workspace, root} = setup(t);
  writeFileSync(join(workspace, 'existing.txt'), 'exact bytes');
  mkdirSync(join(root, 'outside'));
  symlinkSync(join(root, 'outside'), join(workspace, 'link'), 'junction');
  const entries = [task('existing'), task('symlink', {evidencePath: 'link/file.txt'}), task('wrong', {prompt: 'other bytes'})];
  const runner = new Runner(store, configuredAdapters());
  for (const entry of entries) {
    store.submit('user', entry.id, entry);
    store.authorize(entry.id, realNow() + 60_000);
    assert(await runner.once(new AbortController().signal));
    assert.equal(store.task(entry.id).status, 'failed');
  }
});

test('cancellation fences late evidence and acceptance', t => {
  let time = 100;
  const {store} = setup(t, () => time);
  store.submit('user', 'one', task('a'));
  store.authorize('a', 10_000);
  const dispatch = store.claim('worker', ['fake']);
  store.cancel('a');
  assert.equal(store.observe(dispatch), 'cancel');
  store.finish(dispatch, {status:'succeeded',usedUnits:0,detail:'late'}, {path:'a.txt',sha256:digest('exact bytes')});
  assert.equal(store.task('a').status,'cancelled');
});

test('the CLI daemon processes newly authorized work and preserves completion across restart', {timeout: 20_000}, async t => {
  const {db, store} = setup(t);
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const env = {...process.env, PERPETUAL_DB: db, PERPETUAL_WORKERS:'2'};
  async function startDaemon() {
    const child = spawn(process.execPath, [cli, 'daemon'], {env, stdio:['ignore','pipe','inherit']});
    const lines = createInterface({input: child.stdout});
    const exited = once(child,'exit');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await exited;
    });
    const started = await Promise.race([
      once(lines,'line').then(([line]) => JSON.parse(line)),
      exited.then(([code]) => {throw new Error('Daemon exited ' + code);}),
    ]);
    lines.close();
    assert.deepEqual(started, {kind:'daemon.ready',workers:2});
    return {child, exited};
  }
  const {child, exited} = await startDaemon();
  store.submit('user', 'queued', task('queued'));
  execFileSync(process.execPath, [cli,'authorize','queued','60'], {env});
  for (let i=0; i<50 && store.task('queued').status !== 'completed'; i++) await sleep(50);
  assert.equal(store.task('queued').status, 'completed');
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0,null]);
  await startDaemon();
  const report = JSON.parse(execFileSync(process.execPath, [cli,'report'], {env}));
  assert.equal(report.tasks[0].status, 'completed');
  assert.equal(report.dispatches.length,1);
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

test('plans wait for verified prerequisites and failed runs can be retried through another adapter', async t => {
  const {store, db} = setup(t);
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
  assert(!store.events().some(event => event.kind === 'plan.completed'));
  assert(await runner.once(signal));
  assert.equal(store.task('b').status, 'completed');
  const reopened = new Store(db);
  try {
    assert.equal(await new Runner(reopened, adapters).once(signal), false);
    const completed = reopened.events().filter(event => event.kind === 'plan.completed');
    assert.equal(completed.length, 1);
    assert.equal(completed[0].entity, 'plan');
    const lastDispatchId = reopened.report().dispatches.find(dispatch => dispatch.taskId === 'b').id;
    assert.deepEqual(JSON.parse(completed[0].detail), {
      source: 'user', eventId: 'plan', projectId: 'project', lastTaskId: 'b', lastDispatchId,
      verifiedArtifacts: [
        {taskId:'a2', path:'proof.txt', sha256:digest('from acp')},
        {taskId:'b', path:'b.txt', sha256:digest('exact bytes')},
      ],
    });
  } finally {
    reopened.close();
  }
});

test('goal wakes survive restart and accept exactly one proposed plan per claim', async t => {
  let now = 10_000;
  const {store, db, workspace} = setup(t, () => now);
  const wakeId = store.startGoal('goal', 'project', 'Verify execution', 'Both rounds leave evidence');
  assert.equal(store.startGoal('goal', 'project', 'Verify execution', 'Both rounds leave evidence'), wakeId);
  assert.throws(() => store.startGoal('goal', 'project', 'Verify execution', 'Changed'), /different details/);
  const lostClaim = store.claimPlanningWake(1_000);
  const restarted = new Store(db, () => now);
  try {
    assert.equal(restarted.claimPlanningWake(1_000), undefined);
    now += 1_000;
    const start = restarted.claimPlanningWake(1_000);
    assert.equal(start.id, wakeId);
    assert.notEqual(start.claimToken, lostClaim.claimToken);
    assert.throws(() => store.submitPlanningWake(wakeId, lostClaim.claimToken, [task('stale')]), /expired/);
    store.addProject('other', workspace, 4);
    assert.throws(() => restarted.submitPlanningWake(wakeId, start.claimToken,
      [task('wrong', {projectId: 'other'})]), /claimed goal and project/);
    assert.throws(() => store.task('wrong'), /Unknown task/);
    const first = [task('first-round')];
    assert.deepEqual(restarted.submitPlanningWake(wakeId, start.claimToken, first), ['first-round']);
    assert.deepEqual(store.submitPlanningWake(wakeId, start.claimToken, first), ['first-round']);
    assert.throws(() => store.submitPlanningWake(wakeId, start.claimToken, [task('different')]), /Conflicting/);
    assert.equal(store.claim('worker', ['fake']), undefined);
    store.authorizePlan('goal-planner', String(wakeId), now + 60_000);
    assert(await new Runner(store, configuredAdapters({})).once(new AbortController().signal));
    assert.equal(store.task('first-round').status, 'completed');
  } finally {
    restarted.close();
  }
  const nextProcess = new Store(db, () => now);
  try {
    const next = nextProcess.claimPlanningWake(1_000);
    const event = store.events().find(event => event.kind === 'plan.completed');
    assert.equal(next.goalId, 'goal');
    assert.equal(next.eventSequence, event.sequence);
    assert.equal(store.claimPlanningWake(1_000), undefined);
    store.setProjectPause('project', true);
    assert.equal(store.claimPlanningWake(1_000), undefined);
    store.setProjectPause('project', false);
    assert.throws(() => nextProcess.submitPlanningWake(next.id, next.claimToken, [task('stale-next')]), /expired/);
    const resumed = store.claimPlanningWake(1_000);
    assert.equal(resumed.id, next.id);
    nextProcess.submitPlanningWake(resumed.id, resumed.claimToken, [task('second-round')]);
    assert.equal(nextProcess.task('second-round').status, 'proposed');
    assert.equal(store.claim('worker', ['fake']), undefined);
    assert.equal(store.claimPlanningWake(1_000), undefined);
  } finally {
    nextProcess.close();
  }
});

test('automatic planning stops retrying a failing wake and leaves manual recovery available', t => {
  let now = 10_000;
  const {store, db} = setup(t, () => now);
  const id = store.startGoal('goal', 'project', 'Verify execution', 'Test recovery');
  for (let attempts=0; attempts<3; attempts++) {
    const wake = store.claimPlanningWake(1_000, {goal:1});
    assert.equal(wake.id, id);
    store.recordPlanningFailure(wake.id, wake.claimToken);
    store.recordPlanningFailure(wake.id, wake.claimToken);
    assert.equal(store.claimPlanningWake(1_000, {goal:1}), undefined);
    now += 1_000;
  }
  const restarted = new Store(db, () => now);
  try {
    assert.equal(restarted.events().filter(event => event.kind==='planning.wake.failed').length, 3);
    assert.equal(restarted.claimPlanningWake(1_000, {goal:1}), undefined);
    assert.equal(restarted.claimPlanningWake(1_000).id, id);
  } finally {
    restarted.close();
  }
});

test('configured Git check rejects whitespace errors independently of a matching artifact', async t => {
  const {store, workspace} = setup(t);
  execFileSync('git', ['init', '-q', workspace]);
  const tracked = join(workspace, 'tracked.txt');
  writeFileSync(tracked, 'initial\n');
  execFileSync('git', ['add', 'tracked.txt'], {cwd:workspace});
  execFileSync('git', ['-c','user.name=Fixture','-c','user.email=fixture@example.invalid',
    'commit','-q','-m','Baseline'], {cwd:workspace});
  const revision = execFileSync('git',['rev-parse','HEAD'],{cwd:workspace, encoding:'utf8'}).trim();
  const runner = new Runner(store, configuredAdapters({}), new Set(['project']));
  for (const [id, change, expected] of [
    ['bad', 'bad \n', 'failed'],
    ['good', 'good\n', 'completed'],
  ]) {
    writeFileSync(tracked, change);
    store.submitPlan('user',id,[task(id)]);
    store.authorizePlan('user',id,Date.now()+60_000);
    assert(await runner.once(new AbortController().signal));
    assert.equal(store.task(id).status,expected);
  }
  const events = store.events();
  const checks = events.filter(e=>e.kind==='dispatch.finished').map(e=>JSON.parse(e.detail).result.engineeringCheck);
  assert.deepEqual(checks.map(check=>[check.status,check.revision]),[['failed',revision],['passed',revision]]);
  assert.match(checks[0].output,/trailing whitespace/);
  const completed = events.filter(e=>e.kind==='plan.completed');
  assert.deepEqual(completed.map(e=>e.entity),['good']);
  assert.deepEqual(JSON.parse(completed[0].detail).engineeringCheck,{kind:'git-diff-check',revision,status:'passed'});
});

test('closing a goal fences its planning and execution without stopping its project', t => {
  const {store, db} = setup(t);
  const id = store.startGoal('close','project','Verify execution','Fixture');
  const wake = store.claimPlanningWake(1_000);
  store.submitPlanningWake(id,wake.claimToken,[task('a-running'),task('b-queued')]);
  store.authorizePlan('goal-planner',String(id),Date.now()+60_000);
  const dispatch = store.claim('runner',['fake']);
  assert.equal(dispatch.taskId,'a-running');
  store.submit('user','unrelated',task('unrelated'));
  store.authorize('unrelated',Date.now()+60_000);
  store.closeGoal('close','Explicit stop');
  store.closeGoal('close','Repeat the request');
  const reopened = new Store(db);
  try {
    assert.equal(reopened.task('b-queued').status,'cancelled');
    assert.equal(reopened.observe(dispatch),'cancel');
    assert(reopened.finish(dispatch,{status:'succeeded',usedUnits:0,detail:'Late completion'},
      {path:'a-running.txt',sha256:digest('exact bytes')}));
    assert.equal(reopened.task('a-running').status,'cancelled');
    assert.throws(()=>reopened.retry('a-running','retry','fake',0),/closed goal/);
    assert.equal(reopened.claim('other',['fake']).taskId,'unrelated');
    assert.equal(reopened.events().filter(e=>e.kind==='goal.closed').length,1);
    assert(reopened.report().goals.find(goal=>goal.id==='close').closedAt);
    const waiting = reopened.startGoal('waiting','project','Verify execution','Fixture');
    const stale = reopened.claimPlanningWake(1_000);
    reopened.closeGoal('waiting','No proposal needed');
    assert.throws(()=>reopened.submitPlanningWake(waiting,stale.claimToken,[task('stale')]),/expired/);
    assert.equal(reopened.claimPlanningWake(1_000),undefined);
  } finally { reopened.close(); }
});

test('report delivery retries across daemon restart with the same idempotency key', {timeout: 12_000}, async t => {
  const start = Date.now();
  let time = start - 2_000;
  const {store, db} = setup(t, () => time);
  store.scheduleReports(1_000);
  time = start;
  store.reportIfDue();
  store.scheduleReports(0);
  const deliveries = [];
  const receiver = createServer(async (req,res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    deliveries.push({key:req.headers['idempotency-key'], body:JSON.parse(body)});
    res.writeHead(deliveries.length===1 ? 503 : 204).end();
  });
  receiver.listen(0,'127.0.0.1');
  await once(receiver,'listening');
  const workers = [];
  t.after(async () => {
    for (const worker of workers) {
      if (worker.exitCode !== null || worker.signalCode !== null) continue;
      const done = once(worker,'exit');
      worker.kill('SIGTERM');
      await done;
    }
    receiver.closeAllConnections();
    await new Promise(done=>receiver.close(done));
  });
  const cli = fileURLToPath(new URL('../dist/cli.js',import.meta.url));
  const env = {...process.env, PERPETUAL_DB:db,
    PERPETUAL_REPORT_WEBHOOK_URL:`http://127.0.0.1:${receiver.address().port}/reports`};
  const launch = () => {
    const child = spawn(process.execPath,[cli,'daemon'],{env,stdio:['ignore','ignore','inherit']});
    workers.push(child);
    return child;
  };
  async function waitForEvent(kind) {
    for (let i=0;i<140;i++) {
      if (store.events().some(event=>event.kind===kind)) return;
      await sleep(50);
    }
    assert.fail('Missing ' + kind);
  }
  const first = launch();
  await waitForEvent('report.delivery_failed');
  const closed = once(first,'exit');
  first.kill('SIGTERM');
  await closed;
  launch();
  await waitForEvent('report.delivered');
  assert.equal(deliveries.length,2);
  assert(deliveries[0].key);
  assert.deepEqual(deliveries[0],deliveries[1]);
  assert.deepEqual({...store.report().reportDelivery},{delivered:1,pending:0,exhausted:0});
});

test('goal mandate queues in-scope work and fences dispatch when revoked', t => {
  let now = 10_000;
  const {store, db} = setup(t, () => now);
  store.startGoal('goal','project','Verify execution','Fixture');
  store.grantGoalMandate('goal','fake',3,now+60_000);
  const first = store.claimPlanningWake(1_000);
  store.submitPlanningWake(first.id,first.claimToken,[task('first')],true);
  const dispatch = store.claim('runner',['fake']);
  assert.equal(dispatch.taskId,'first');
  assert(store.finish(dispatch,{status:'succeeded',usedUnits:0,detail:'Fixture'},
    {path:'first.txt',sha256:digest('exact bytes')}));
  const next = store.claimPlanningWake(1_000);
  store.submitPlanningWake(next.id,next.claimToken,[task('over-limit')],true);
  assert.equal(store.task('over-limit').status,'proposed');
  assert.equal(store.claim('runner',['fake']),undefined);
  store.startGoal('other','project','Verify execution','Fixture');
  store.grantGoalMandate('other','fake',2,now+60_000);
  const other = store.claimPlanningWake(1_000);
  store.submitPlanningWake(other.id,other.claimToken,[task('other')],true);
  const active = store.claim('runner',['fake']);
  assert.equal(active.taskId,'other');
  store.revokeGoalMandate('other');
  const reopened = new Store(db, () => now);
  try {
    assert.equal(reopened.observe(active),'cancel');
    assert(reopened.finish(active,{status:'succeeded',usedUnits:0,detail:'Late fixture'},
      {path:'other.txt',sha256:digest('exact bytes')}));
    assert.equal(reopened.task('other').status,'cancelled');
    reopened.authorize('over-limit',now+60_000);
    assert.equal(reopened.claim('runner',['fake']).taskId,'over-limit');
  } finally { reopened.close(); }
});

test('portfolio reservation and periodic report use shared persistent state', t => {
  let time = 100;
  const {store, db, root} = setup(t, () => time);
  const otherWorkspace = join(root,'second');
  mkdirSync(otherWorkspace);
  store.addProject('second',otherWorkspace,10);
  store.setPortfolioBudget(5);
  for (const [id,projectId] of [['a','project'],['b','second']]) {
    store.submit('user', id, task(id, {projectId,reserveUnits:5}));
    store.authorize(id,80_000);
  }
  assert.equal(store.claim('one',['fake']).taskId,'a');
  const second = new Store(db, () => time);
  try {
    assert.equal(second.claim('two',['fake']),undefined);
    assert.equal(store.task('b').status,'blocked');
    store.scheduleReports(1000);
    time += 1001;
    second.reportIfDue();
    store.reportIfDue();
    assert.equal(store.events().filter(e=>e.kind==='report.generated').length,1);
  } finally { second.close(); }
});

test('confirmed usage is idempotent, updates budget exposure, and cannot settle an unknown run', t => {
  const {store, db} = setup(t);
  store.submit('user','a',task('a',{reserveUnits:3}));
  store.authorize('a', realNow()+60_000);
  const dispatch=store.claim('one',['fake']);
  const receipt={dispatchId:dispatch.id, provider:'fixture', receiptId:'r1', usedUnits:8};
  assert.throws(()=>store.confirmUsage(receipt),/settled dispatch/);
  store.finish(dispatch,{status:'failed',usedUnits:null,detail:'estimated'});
  assert.equal(store.report().projects[0].committedUnits,3);
  assert.deepEqual(store.confirmUsage(receipt),{dispatchId:dispatch.id,usedUnits:8,replayed:false});
  const second = new Store(db);
  try {
    assert.equal(second.confirmUsage(receipt).replayed,true);
    assert.throws(()=>second.confirmUsage({...receipt,usedUnits:1}),/conflicts/);
    assert.throws(()=>second.confirmUsage({...receipt,receiptId:'r2'}),/already has/);
    assert.equal(second.report().projects[0].committedUnits,8);
    assert.equal(second.report().dispatches[0].usageReceiptId,'r1');
    assert.equal(second.events().filter(e=>e.kind==='dispatch.usage.confirmed').length,1);
    second.submit('user','b',task('b',{reserveUnits:3}));
    second.authorize('b',realNow()+60_000);
    assert.equal(second.claim('two',['fake']),undefined);
    assert.equal(second.task('b').status,'blocked');

    second.submit('user','c',task('c',{reserveUnits:2}));
    second.authorize('c',realNow()+60_000);
    const active = second.claim('two',['fake']);
    second.finish(active,{status:'unknown',detail:'interrupted'});
    assert.throws(()=>second.confirmUsage({...receipt,dispatchId:active.id,receiptId:'r3'}),/settled dispatch/);
    assert.equal(second.report().projects[0].committedUnits,10);
  } finally { second.close(); }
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
  assert.match(await (await fetch(url)).text(), /<title>Perpetua<\/title>/);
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

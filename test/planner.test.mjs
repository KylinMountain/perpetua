import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { Store } from '../dist/store.js';

const sha = input => createHash('sha256').update(input).digest('hex');

test('model proposes a plan within fixed boundaries, and one explicit approval starts the plan', {timeout: 20_000}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'perpetual-plan-'));
  const db = join(root, 'state.sqlite');
  const ws = join(root, 'workspace');
  mkdirSync(ws);
  const store = new Store(db);
  store.addProject('fixture', ws, 5);
  let requests = 0;
  const server = createServer(async (req, res) => {
    let input = '';
    for await (const chunk of req) input += chunk;
    requests++;
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(JSON.parse(input).model, 'fixture-model');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({choices: [{message: {content: JSON.stringify({tasks: [
      {id: 'step-1', prompt: 'first', after: [], adapter: 'claude', reserveUnits: 3},
      {id: 'step-2', prompt: 'second', after: ['step-1'], evidencePath: '../ignored.txt'},
    ]})}}]}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    store.close();
    rmSync(root,{recursive:true, force:true});
  });
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const env = {
    ...process.env, PERPETUAL_DB: db, PERPETUAL_PLANNER_MODEL: 'fixture-model',
    PERPETUAL_PLANNER_URL: `http://127.0.0.1:${server.address().port}/v1/chat/completions`,
  };
  const file = join(root, 'goal.json');
  const goal = {
    projectId: 'fixture', goal: 'Two bounded steps', brief: 'First before second',
    artifacts: ['first', 'second'].map((content, i) => ({
      id: 'step-' + (i+1), evidencePath: content + '.txt', expectedSha256: sha(content), adapter: 'fake', reserveUnits: 0,
    })),
  };
  writeFileSync(file, JSON.stringify(goal));
  async function run(...args) {
    const child = spawn(process.execPath, [cli,...args], {env, stdio:['ignore','pipe','pipe']});
    const collect = async stream => {
      let data = '';
      for await (const chunk of stream) data += chunk;
      return data;
    };
    const result = once(child, 'exit');
    const [out, err, [code]] = await Promise.all([collect(child.stdout), collect(child.stderr), result]);
    return {out,err,code};
  }

  assert.deepEqual(JSON.parse((await run('propose','planner','one',file)).out).taskIds, ['step-1','step-2']);
  assert.equal((await run('propose','planner','one',file)).code, 0);
  assert.equal(requests, 1);
  assert.equal(store.claim('before-approval',['fake']), undefined);
  writeFileSync(file, JSON.stringify({...goal, brief: 'changed'}));
  const conflict = await run('propose','planner','one',file);
  assert.equal(conflict.code, 1);
  assert.match(conflict.err, /Conflicting duplicate/);
  const review = JSON.parse((await run('show-plan','planner','one')).out);
  assert.equal(review[0].adapter, 'fake');
  assert.equal(review[0].reserveUnits, 0);
  assert.equal(review[1].evidencePath, 'second.txt');
  assert.deepEqual(review[1].after, ['step-1']);
  assert.equal((await run('authorize-plan','planner','one','60')).code, 0);
  assert.equal((await run('run-once')).code, 0);
  assert.equal((await run('run-once')).code, 0);
  assert.deepEqual(store.plan('planner','one').map(task => task.status), ['completed','completed']);
});

test('daemon plans two configured rounds across restart using verified completion context', {timeout: 20_000}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'perpetua-planning-worker-'));
  const db = join(root, 'state.sqlite');
  const store = new Store(db);
  const requests = [];
  const children = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const context = JSON.parse(JSON.parse(raw).messages[1].content);
    requests.push(context);
    const tasks = context.artifacts.map(({id}) => ({id, prompt:id, after:[]}));
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({tasks})}}]}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child,'exit');
        child.kill('SIGTERM');
        await closed;
      }
    }
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    store.close();
    rmSync(root, {recursive:true,force:true});
  });
  store.addProject('project', root, 10);
  store.startGoal('uncatalogued', 'project', 'Other goal', 'Operator-managed');
  store.startGoal('goal', 'project', 'Two rounds', 'Both files verified');
  const file = join(root, 'catalog.json');
  writeFileSync(file, JSON.stringify({goal:['first','second'].map(id => [{
    id, evidencePath:id+'.txt', expectedSha256:sha(id), adapter:'fake', reserveUnits:0,
  }])}));
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const env = {...process.env, PERPETUAL_DB:db, PERPETUAL_PLANNING_CATALOG:file,
    PERPETUAL_PLANNER_URL:`http://127.0.0.1:${server.address().port}`, PERPETUAL_PLANNER_MODEL:'fixture'};
  function launch() {
    const child = spawn(process.execPath, [cli,'daemon'], {env, stdio:['ignore','ignore','inherit']});
    children.push(child);
    return child;
  }
  async function waitUntil(check) {
    for (let i=0; i<120; i++) {
      const result = check();
      if (result) return result;
      await sleep(50);
    }
    assert.fail('Timed out waiting for the daemon');
  }
  const first = launch();
  const event = await waitUntil(() => store.events().find(e => e.kind==='goal.plan.proposed'));
  const {eventId} = JSON.parse(event.detail);
  assert.equal(store.task('first').status,'proposed');
  assert.equal(store.claim('before-approval',['fake']), undefined);
  const closed = once(first,'exit');
  first.kill('SIGTERM');
  await closed;
  store.authorizePlan('goal-planner', eventId, Date.now()+60_000);
  launch();
  await waitUntil(() => store.events().filter(e => e.kind==='goal.plan.proposed').length===2);
  assert.equal(store.task('first').status,'completed');
  assert.equal(store.task('second').status,'proposed');
  assert.equal(store.claim('before-second-approval',['fake']), undefined);
  assert.equal(requests.length,2);
  assert.equal(requests[0].previousOutcome,undefined);
  assert.equal(requests[1].previousOutcome.lastTaskId,'first');
  assert.deepEqual(requests[1].previousOutcome.verifiedArtifacts, [
    {taskId:'first',path:'first.txt',sha256:sha('first')},
  ]);
});

test('database upgrade reconstructs the existing plan membership and retains queued tasks', t => {
  const root = mkdtempSync(join(tmpdir(), 'perpetual-upgrade-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const db = join(root,'state.sqlite');
  const store = new Store(db);
  store.addProject('p', root, 1);
  const first = {id:'one',projectId:'p',goal:'g',prompt:'hi',evidencePath:'one.txt',expectedSha256:sha('hi'),adapter:'fake',reserveUnits:0};
  store.submitPlan('source','event',[first,{...first,id:'two',evidencePath:'two.txt',after:['one']}]);
  store.authorize('one',Date.now()+60_000);
  store.close();
  const old = new DatabaseSync(db);
  old.exec(`DROP TABLE mandate_tasks; DROP TABLE goal_mandates; DROP TABLE report_outbox;
    DROP TABLE goal_plans; DROP TABLE planning_wakes; DROP TABLE goals;
    DROP TABLE plan_members; DROP TABLE planner_inputs; DROP TABLE confirmed_usage; PRAGMA user_version=1;`);
  old.close();
  const upgraded = new Store(db);
  try {
    assert.deepEqual(upgraded.plan('source','event').map(({id,status,after}) => ({id,status,after})), [
      {id:'one',status:'queued',after:[]},{id:'two',status:'proposed',after:['one']},
    ]);
  } finally { upgraded.close(); }
});

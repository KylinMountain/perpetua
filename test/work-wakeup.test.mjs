import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { beginExecution, confirmExecutionActivity, recordExecution } from '../dist/core/execution-protocol.js';
import { ticketBoard, ticketStatus } from '../dist/core/ticket-board.js';
import { Runtime } from '../dist/core/runtime.js';
import { Storage } from '../dist/core/storage.js';
import { WorkWake, watchWorkTransitions } from '../dist/core/work-wakeup.js';

test('a Work signal publishes only after the outer commit; rolled-back hints disappear', async t => {
  const store = await Storage.open(':memory:');
  const wake = new WorkWake();
  const unwatch = watchWorkTransitions(store.db, wake);
  t.after(() => { unwatch(); store.close(); });
  const queue = id => store.db.prepare(`INSERT INTO engineering_delivery
    (owner_id,report_id,project_id,project_version,goal,state)
    VALUES ('owner',?,'fixture',1,'{}','queued')`).run(id);
  const generation = wake.snapshot();
  assert.throws(() => store.transaction(() => {
    queue('rolled-back');
    assert.equal(wake.snapshot(), generation);
    throw new Error('rollback');
  }), /rollback/);
  await flush();
  assert.equal(wake.snapshot(), generation);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM engineering_delivery').get().n, 0);

  store.transaction(() => {
    queue('one');
    queue('two');
    assert.equal(wake.snapshot(), generation);
  });
  // A rollback before the commit hint drains must not erase the earlier committed work.
  assert.throws(() => store.transaction(() => { queue('rolled-back-again'); throw new Error('rollback'); }), /rollback/);
  await flush();
  assert.equal(wake.snapshot(), generation + 1);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM engineering_delivery').get().n, 2);

  // Idempotent changes are not progress and cannot cause an idle spin.
  store.db.exec("UPDATE engineering_delivery SET state='queued' WHERE report_id='one'");
  await flush();
  assert.equal(wake.snapshot(), generation + 1);
  store.db.exec("UPDATE engineering_delivery SET exit_confirmed=1 WHERE report_id='one'");
  await flush();
  assert.equal(wake.snapshot(), generation + 2);
});

test('event-only workers scan at startup, retain a wake during an empty scan, then sleep and drain on shutdown', async t => {
  const ready = Promise.withResolvers();
  const inspected = Promise.withResolvers();
  const processed = Promise.withResolvers();
  const no = () => false;
  const governance = { claimExecution: no, claimPlanning: no, nextVerification: no,
    nextPublicationReconciliation: no, nextLocalDeploymentCheck: no, produceDueBrief: no,
    produceDueAttention: no, produceDueSecretary: no };
  const runtime = new Runtime(governance, async () => undefined, {}, {}, 0);
  const wake = new WorkWake();
  const schedule = { wake, fallbackMs: null };
  const stop = new AbortController();
  let scans = 0, available = false;
  const run = runtime.run(stop.signal, [{ id: 'work', work: schedule, step: async () => {
    scans++;
    if (scans === 1) {
      ready.resolve();
      await inspected.promise;
      return false;
    }
    if (available) { processed.resolve(); available = false; }
    return false;
  } }], undefined, schedule);
  t.after(async () => { inspected.resolve(); stop.abort(); await run; });

  await ready.promise;
  available = true;
  wake.wake(); // The first step has already observed empty but has not returned it yet.
  inspected.resolve();
  await processed.promise;
  await flush();
  assert.equal(scans, 2);
  assert.equal(runtime.health().state, 'ready');
});

test('a missed wake is recovered by the fallback scan and a late waiter can be aborted', async () => {
  const wake = new WorkWake();
  const generation = wake.snapshot();
  const stopping = new AbortController();
  await wake.wait(generation, stopping.signal, 5);
  assert.equal(wake.snapshot(), generation, 'fallback is separate from a real event');

  const sleeping = wake.wait(generation, stopping.signal, null);
  stopping.abort();
  await sleeping;
  await wake.wait(generation, stopping.signal, null);
});

test('Work board and exact ticket status do not turn a launch intent or a native session ID into a start', async t => {
  const store = await Storage.open(':memory:');
  t.after(() => store.close());
  const { db } = store;
  db.exec(`INSERT INTO engineering_delivery
    (owner_id,report_id,project_id,project_version,goal,state,attempt_count,ticket_key)
    VALUES ('owner','row','fixture',1,'{}','running',2,'PP-00001');
    INSERT INTO tickets (owner_id,key,project_id,seq,department,title,record_kind,record_id,created_at)
    VALUES ('owner','PP-00001','fixture',1,'engineering','Fix fixture','engineering','row',1000)`);
  const operationId = 'engineering:row:2';
  assert.equal(beginExecution(db, {
    ownerId: 'owner', operationId, domain: 'engineering', taskId: 'ticket:PP-00001',
    inputVersion: '2', lane: 'legacy', now: 1000, resources: [],
  }).status, 'committed');
  const state = () => {
    const point = ticketStatus(db, 'owner', 'PP-00001', 1001, {});
    assert.equal(ticketBoard(db, 'owner', {}, 1001)[0].status, point.status);
    return point;
  };
  assert.equal(state().status, 'todo');
  assert.match(state().statusNote, /等执行器确认/);
  assert.equal(recordExecution(db, 'owner', operationId, { kind: 'running', evidenceRef: 'native-session', now: 1000 }).status, 'recorded');
  assert.equal(state().status, 'todo', 'the session can exist before the adapter is called');
  db.exec("UPDATE engineering_delivery SET worker_pid=123,actual_runtime='claude' WHERE owner_id='owner' AND report_id='row'");
  assert.equal(state().status, 'in_progress');
  db.exec("UPDATE engineering_delivery SET state='cancelled' WHERE owner_id='owner' AND report_id='row'");
  assert.equal(state().status, 'cancelled', 'an old execution cannot overwrite the ticket state');
});


test('committed native activity wakes child observers while queue admission alone does not',async t=>{
  const store=await Storage.open(':memory:'),wake=new WorkWake();
  const stop=watchWorkTransitions(store.db,wake);
  t.after(()=>{stop();store.close();});
  const {db}=store;
  assert.equal(beginExecution(db,{ownerId:'owner',domain:'engineering',taskId:'ticket:PP-00001',
    operationId:'op',inputVersion:'1',lane:'legacy',resources:[],now:1}).status,'committed');
  await flush();
  assert.equal(wake.snapshot(),0);
  assert.throws(()=>store.transaction(()=>{
    assert.equal(confirmExecutionActivity(db,'owner','op','session',2),true);
    throw Error('rollback activity');
  }),/rollback/);
  await flush();
  assert.equal(wake.snapshot(),0);
  assert.equal(confirmExecutionActivity(db,'owner','op','session',2),true);
  await flush();
  assert.equal(wake.snapshot(),1);
  assert.equal(confirmExecutionActivity(db,'owner','op','session',3),true);
  await flush();
  assert.equal(wake.snapshot(),1,'retrying the same proof does not wake a second time');
});

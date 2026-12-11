import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { EngineeringDelivery } from '../dist/business/engineering/engineering-delivery.js';
import { beginExecution, recordExecution } from '../dist/core/execution-protocol.js';
import { Governance } from '../dist/core/governance.js';
import { Runtime } from '../dist/core/runtime.js';
import { Storage } from '../dist/core/storage.js';
import { WorkWake, watchWorkTransitions } from '../dist/core/work-wakeup.js';
import { WorkspaceRegistry } from '../dist/core/workspace-registry.js';

for (const releaseDuringDenial of [false,true]) test(releaseDuringDenial
  ? 'a positive slot release between rolled-back admission and persisted wait cannot be lost'
  : 'a real local slot release wakes an already denied Engineering ticket without fallback scans', { timeout: 10_000 }, async t => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'pika-capacity-wakeup-')));
  const workspace = join(folder, 'repo');
  await mkdir(workspace);
  const store = await Storage.open(':memory:');
  const wake = new WorkWake();
  const unwatch = watchWorkTransitions(store.db, wake);
  const now = () => 10_000; // No elapsed retry or fallback can mask a missing release.
  const owner = 'owner';
  const governance = new Governance(store, { now });
  const registry = new WorkspaceRegistry(store.db, owner, { dataDirectory: folder, executionSlots: 1, now });
  const invocations = [];
  const delivery = new EngineeringDelivery(store.db, governance, owner, () => ({ kind: 'claude', bin: 'fixture-claude' }),
    async () => {}, async (_agent, _workspace, prompt, _signal, _record, turn) => {
      invocations.push(prompt);
      turn.started?.();
      return { text: 'Fixture delivery without using a real provider.', sessionId: 'test-engineering' };
    }, now, { workspaces: registry });
  const no = () => false;
  const runtimeGov = { claimExecution: no, claimPlanning: no, nextVerification: no, nextPublicationReconciliation: no,
    nextLocalDeploymentCheck: no, produceDueBrief: no, produceDueAttention: no, produceDueSecretary: no };
  const schedule = { wake, fallbackMs: null };
  const stop = new AbortController();
  let running;
  t.after(async () => {
    stop.abort();
    await running;
    unwatch();
    store.close();
    await rm(folder, {recursive: true, force: true});
  });
  const command = (type, payload) => {
    const current = governance.status(owner).find(item => item.id === 'eng');
    assert.equal(governance.command(owner, { version: 1, projectId: 'eng', commandId: 'fixture-' + type, type, payload,
      ...(current ? { expectedVersion: current.version } : {}) }).verdict, 'allow');
  };
  command('CreateProject', { title: 'Engineering fixture', workspace });
  command('ActivateCharter', { purpose: 'Verify a deliberately held local execution slot.', reportIntervalMs: 60_000 });
  command('RecordProjectDirective', { kind: 'handover', payload: { department: 'engineering' } });

  const hold = (operationId, occupiesSlot = true) => beginExecution(store.db, {
    ownerId:owner, domain:'lab', taskId:operationId, operationId, inputVersion:'1', lane:'legacy',
    resources:[], now:now(), occupiesSlot,
  });
  assert.equal(hold('original-lab-slot').status,'committed');
  assert.equal(hold('other-nonlocal-attempt',false).status,'committed');
  let raceObserved=false;
  if (releaseDuringDenial) {
    const prepare=registry.prepareLaunch.bind(registry);
    registry.prepareLaunch=(...args)=>{
      const gate=prepare(...args);
      return (...input)=>{
        const admission=gate(...input);
        if (admission.reason==='execution_slot_busy' && !raceObserved) {
          raceObserved=true;
          queueMicrotask(()=>{
            assert.equal(recordExecution(store.db,owner,'original-lab-slot',
              {kind:'completed',evidenceRef:'after-denial-before-wait',now:now()}).status,'recorded');
          });
        }
        return admission;
      };
    };
  }
  const result = await delivery.dispatch({ projectId:'eng', goal:'Exercise the capacity wake',
    workspace:'main', session:{mode:'new',tool:'claude'}, operationId:'engineering-request' });
  assert.equal(result.status,'queued');
  const row = () => store.db.prepare('SELECT state,wait_reason,retry_at,attempt_count FROM engineering_delivery WHERE report_id=?').get(result.reportId);
  const observer = { id:'engineering-1', step:signal=>delivery.next(signal,0), work:schedule };
  running = new Runtime(runtimeGov, async () => undefined, {}, {}, 0).run(stop.signal,[observer],undefined,schedule);
  async function until(check,label) {
    for (let index=0;index<150 && !check();index++) await delay(15);
    assert.ok(check(),label);
  }
  if (releaseDuringDenial) {
    await until(()=>row()?.state==='in_review','the release committed before the wait was saved, but was still observed');
    assert.ok(raceObserved,'the initial launch was actually denied');
    assert.equal(invocations.length,1);
    assert.equal(row().attempt_count,1);
    return;
  }
  await until(()=>row()?.wait_reason==='execution_slot_busy','the worker observed and parked for the shared capacity gate');
  assert.equal(invocations.length,0);
  assert.equal(row().retry_at,15_000);
  const quotaWait=store.db.prepare(`INSERT INTO engineering_delivery
    (owner_id, report_id, project_id, project_version, goal, state, wait_reason, retry_at)
    VALUES ('owner','not-due-quota','eng',1,'{}','awaiting_resource','daily_call_limit', ?)`);
  quotaWait.run(60_000);
  const quotaRetry=()=>store.db.prepare("SELECT retry_at FROM engineering_delivery WHERE report_id='not-due-quota'").get().retry_at;
  assert.equal(recordExecution(store.db,owner,'other-nonlocal-attempt',{kind:'completed',evidenceRef:'nonlocal-final',now:now()}).status,'recorded');
  await delay(30);
  assert.equal(row().retry_at,15_000,'non-local completion cannot accelerate the local slot retry');
  assert.equal(hold('old-detached-slot').status,'committed');
  assert.equal(recordExecution(store.db,owner,'old-detached-slot',{kind:'unknown',evidenceRef:'uncertain',now:now()}).status,'recorded');
  assert.equal(recordExecution(store.db,owner,'old-detached-slot',{kind:'stopped',evidenceRef:'exact-old-stop',now:now()}).status,'recorded');
  await delay(30);
  assert.equal(row().retry_at,15_000,'uncertainty or confirmation of an already nonoccupying unknown attempt is not a slot release');
  assert.throws(()=>store.transaction(()=>{
    recordExecution(store.db,owner,'original-lab-slot',{kind:'completed',evidenceRef:'rolled-back',now:now()});
    throw new Error('deliberate rollback');
  }),/deliberate rollback/);
  await delay(30);
  assert.equal(row().retry_at,15_000,'rolled-back release cannot accelerate the retry');
  assert.equal(invocations.length,0);
  assert.equal(recordExecution(store.db,owner,'original-lab-slot',{kind:'completed',evidenceRef:'exact-local-final',now:now()}).status,'recorded');
  await until(()=>invocations.length===1,'the same queued ticket started promptly after its slot was released');
  await until(()=>row()?.state==='in_review','the only invocation handed back its ticket');
  assert.equal(row().attempt_count,1);
  assert.equal(quotaRetry(),60_000,'the real quota/window delay was not cleared');
});

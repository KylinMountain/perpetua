import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Storage } from '../dist/core/storage.js';
import {
  beginExecution, drainExecutionRoute, executionAttempt, executionCapacity,
  recordExecution, recoverExecutions, revokeExecution, switchExecutionLane, uncertainCapacityAlertMs
} from '../dist/core/execution-protocol.js';

async function fixture(t) {
  const dir=await mkdtemp(join(tmpdir(),'execution-protocol-'));
  const path=join(dir,'durable.sqlite');
  let storage=await Storage.open(path);
  t.after(async()=>{ storage.close(); await rm(dir,{recursive:true,force:true}); });
  return {dir,get db(){return storage.db;},reopen:async()=>{storage.close();storage=await Storage.open(path);}};
}
const start=(db, op, changes={})=>beginExecution(db,{ownerId:'owner',domain:'engineering',taskId:'parent',operationId:op,
  inputVersion:'version-1',lane:'legacy',now:10,resources:[],...changes});
const finish=(db, op, kind, evidenceRef=kind)=>recordExecution(db,'owner',op,{kind,evidenceRef,now:20});

test('one durable operation across restart: unknown reserves resources but is not another launch or a free write scope',async t=>{
  const f=await fixture(t), cwd=resolve(f.dir,'shared');
  assert.equal(start(f.db,'A',{domain:'editorial',resources:[{kind:'write_path',key:cwd}],costRef:'oa-budget-A'}).status,'committed');
  assert.equal(finish(f.db,'A','running','native-ack').state,'running');
  await f.reopen();
  assert.equal(recoverExecutions(f.db,'owner',15),1);
  assert.equal(start(f.db,'A',{domain:'editorial',resources:[{kind:'write_path',key:cwd}],costRef:'oa-budget-A'}).status,'replayed');
  assert.equal(start(f.db,'B',{domain:'lab',resources:[{kind:'write_path',key:join(cwd,'sub')}]}).reason,'execution_resource_busy');
  assert.equal(start(f.db,'B',{domain:'lab',resources:[{kind:'write_path',key:resolve(f.dir,'other')}],parallelLimit:2}).status,'committed');
  assert.deepEqual({...executionCapacity(f.db,'owner',21)},{running:1,uncertain:1,needsReconciliation:0,unsettledCostRefs:1});
  assert.equal(finish(f.db,'A','completed','verified-artifact').mayAdopt,true);
  assert.equal(finish(f.db,'A','completed','verified-artifact').status,'replayed');
  assert.equal(finish(f.db,'A','completed','different-artifact').reason,'execution_already_settled');
  assert.equal(start(f.db,'C',{domain:'editorial',taskId:'child',resources:[{kind:'write_path',key:join(cwd,'sub')}]}).status,'committed');
});

test('withdrawal before launch, during unknown and before a route switch cannot adopt stale work',async t=>{
  const f=await fixture(t);
  let calls=0;
  const launch=(key, arg={})=>{
    const r=start(f.db,key,arg);
    if(r.status==='committed')calls++;
    return r;
  };
  assert.equal(launch('before',{authorize:()=>false}).reason,'execution_not_authorized');
  assert.equal(executionAttempt(f.db,'owner','before'),undefined);
  assert.equal(calls,0);
  assert.equal(launch('current').status,'committed');
  assert.equal(drainExecutionRoute(f.db,'owner','engineering','parent',1,11),true);
  assert.equal(launch('not-now',{lane:'pika'}).reason,'execution_route_fenced');
  assert.equal(switchExecutionLane(f.db,'owner','engineering','parent',1,'pika',12).reason,'execution_route_not_quiescent');
  assert.equal(finish(f.db,'current','unknown','missing-receipt').state,'unknown');
  assert.equal(finish(f.db,'current','completed','late-result').mayAdopt,false);
  assert.equal(executionAttempt(f.db,'owner','current').state,'stopped');
  assert.equal(switchExecutionLane(f.db,'owner','engineering','parent',1,'pika',13).epoch,2);
  assert.equal(launch('old',{lane:'pika',expectedEpoch:1}).reason,'execution_epoch_changed');
  assert.equal(launch('new',{lane:'pika',expectedEpoch:2}).status,'committed');
  assert.equal(revokeExecution(f.db,'owner','new',14),true);
  assert.equal(finish(f.db,'new','completed','after-cancel').mayAdopt,false);
  assert.equal(calls,2);
});

test('a committed launch and existing domain budget write roll back together and cannot use a mismatched duplicate',async t=>{
  const f=await fixture(t);
  f.db.exec('BEGIN IMMEDIATE');
  assert.equal(start(f.db,'with-budget',{costRef:'budget-A'}).status,'committed');
  f.db.exec('ROLLBACK');
  assert.equal(executionAttempt(f.db,'owner','with-budget'),undefined);
  assert.equal(start(f.db,'with-budget',{costRef:'budget-A'}).status,'committed');
  assert.equal(start(f.db,'with-budget',{inputVersion:'a-different-snapshot'}).reason,'execution_operation_conflict');
  assert.equal(finish(f.db,'with-budget','not_started','backend-never-called').state,'not_started');
  assert.equal(start(f.db,'with-budget',{costRef:'budget-B'}).status,'committed');
  assert.equal(executionAttempt(f.db,'owner','with-budget').cost_ref,'budget-B');
  assert.equal(finish(f.db,'with-budget','running','exact-native-start').state,'running');
  assert.equal(finish(f.db,'with-budget','not_started','contradiction').reason,'execution_observation_conflict');
});

test('unknown provider capacity is isolated from other providers and non-worker parent handoffs',async t=>{
  const f=await fixture(t);
  assert.equal(start(f.db,'provider-A',{provider:{key:'dsh',limit:1}}).status,'committed');
  finish(f.db,'provider-A','unknown','lost-receipt');
  assert.equal(start(f.db,'provider-B',{domain:'lab',provider:{key:'dsh',limit:1}}).reason,'execution_provider_capacity_unconfirmed');
  assert.equal(start(f.db,'parent-handoff',{domain:'lab',occupiesSlot:false,parallelLimit:1}).status,'committed');
  assert.equal(start(f.db,'provider-C',{domain:'editorial',provider:{key:'codex',limit:1},parallelLimit:1}).status,'committed');
  assert.deepEqual({...executionCapacity(f.db,'owner',21)},{running:1,uncertain:1,needsReconciliation:0,unsettledCostRefs:0});
  finish(f.db,'provider-A','stopped','verified-process-exit');
  assert.equal(start(f.db,'provider-B',{domain:'lab',taskId:'next',provider:{key:'dsh',limit:1},parallelLimit:2}).status,'committed');
});

test('one hour is a diagnostic, not proof an unknown provider turn has stopped',async t=>{
  const f=await fixture(t), cwd=resolve(f.dir,'held');
  const provider={key:'dsh',limit:1};
  assert.equal(start(f.db,'lost',{resources:[{kind:'write_path',key:cwd}],provider}).status,'committed');
  await f.reopen();
  assert.equal(recoverExecutions(f.db,'owner',20),1);
  const boundary=20+uncertainCapacityAlertMs;
  const later=(op,changes,now=boundary)=>start(f.db,op,{domain:'lab',taskId:op,now,parallelLimit:1,...changes});
  assert.equal(executionCapacity(f.db,'owner',boundary-1).needsReconciliation,0);
  assert.equal(executionCapacity(f.db,'owner',boundary).needsReconciliation,1);
  for(const now of [boundary-1,boundary,boundary+1,2*boundary]){
    assert.equal(later('same-provider',{provider},now).reason,'execution_provider_capacity_unconfirmed');
    assert.equal(later('same-path',{resources:[{kind:'write_path',key:join(cwd,'sub')}]},now).reason,'execution_resource_busy');
  }
  assert.equal(later('separate-provider',{provider:{key:'codex',limit:1}}).status,'committed');
  assert.equal(executionAttempt(f.db,'owner','lost').state,'unknown');
  assert.equal(recordExecution(f.db,'owner','lost',{kind:'stopped',evidenceRef:'verified-native-stop',now:boundary+2}).state,'stopped');
  assert.equal(later('same-provider',{provider,parallelLimit:2},boundary+3).status,'committed');
  assert.equal(executionCapacity(f.db,'owner',boundary+4).needsReconciliation,0);
});

test('cancel IO can only happen after the owner receipt transaction commits', async t=>{
  const home=await mkdtemp(join(tmpdir(),'owner-commit-effect-'));
  const storage=await Storage.open(join(home,'employee.sqlite'));
  t.after(async()=>{storage.close();await rm(home,{recursive:true,force:true});});
  const {Governance}=await import('../dist/core/governance.js');
  const governance=new Governance(storage);
  let transmitted=0;
  assert.throws(()=>governance.departmentTransaction(()=>{
    governance.departmentTransaction(()=>governance.afterDepartmentCommit(()=>transmitted++));
    assert.equal(transmitted,0,'no stop before commit');
    throw Error('owner receipt rejected');
  }),/owner receipt rejected/);
  assert.equal(transmitted,0,'rolled-back cancel cannot abort a running worker');
  governance.departmentTransaction(()=>{
    governance.departmentTransaction(()=>governance.afterDepartmentCommit(()=>transmitted++,()=>true));
    assert.equal(transmitted,0);
  });
  assert.equal(transmitted,1);
});

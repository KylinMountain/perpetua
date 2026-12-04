import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {test} from 'node:test';
import {Storage} from '../dist/core/storage.js';
import {Governance} from '../dist/core/governance.js';
import {EmployeeTeam} from '../dist/core/employee-team.js';
import {transferWorkRequest} from '../dist/core/work-requests.js';
import {FixtureAdapter,FixtureVerifier} from '../dist/core/runtime.js';

async function fixture(t) {
  const directory=await mkdtemp(join(tmpdir(),'perpetua-work-transfer-'));
  const path=join(directory,'state.sqlite'),state={storage:await Storage.open(path),now:1000};
  t.after(async()=>{state.storage.close();await rm(directory,{recursive:true,force:true});});
  const open=()=>{state.g=new Governance(state.storage,{now:()=>state.now});state.team=new EmployeeTeam(state.storage.db,'owner',()=>state.now);state.team.initializeDefaults();};
  open();
  state.send=(type,payload,expected='allow')=>{
    const version=state.g.status('owner').find(project=>project.id==='project')?.version;
    const result=state.g.command('owner',{version:1,projectId:'project',commandId:randomUUID(),type,payload,...(version ? {expectedVersion:version} : {})});
    assert.equal(result.verdict,expected,result.reason);return result;
  };
  state.send('CreateProject',{title:'Product',workspace:directory});
  state.send('ActivateCharter',{purpose:'Safely transfer a scoped work request',reportIntervalMs:60000});
  state.send('SetGoal',{goalId:'goal',title:'Independent evidence',baseline:'None',target:'Verified',
    criteria:{kind:'fixtureValue',expected:'verified'},reviewIntervalMs:60000});
  state.send('SetBudget',{units:5});
  state.send('GrantMandate',{goalId:'goal',maxUnits:1,action:'fixture.write',expiresAt:100000});
  state.qa=state.team.resolveRecipient({role:'qa'}).employeeId;
  state.other=state.team.save({name:'第二位 QA',department:'engineering',role:'qa',instructions:'独立复验',runtime:null});
  state.propose=(requestId='work',options={})=>{
    const token=randomBytes(32).toString('hex');
    const result=state.send('ProposeWorkRequest',{requestId,goalId:'goal',fromRole:'engineering',toRole:'qa',deliverable:'A bounded check',
      expected:'verified-'+requestId,evidenceDigest:'a'.repeat(64),acceptanceDigest:createHash('sha256').update(token).digest('hex'),
      deadline:90000,maxUnits:1,dependencies:[],recipientType:'employee',recipientId:state.qa,...options});
    return {token,result};
  };
  state.accept=(requestId='work')=>{const {token}=state.propose(requestId);assert.equal(state.g.respondWorkRequest('owner',requestId,token,'accepted'),true);};
  state.transfer=(changes={})=>transferWorkRequest(state.storage.db,'owner',{projectId:'project',requestId:'work',transferId:'transfer',
    expectedAssignmentVersion:1,recipientType:'employee',recipientId:state.other,reason:'原 QA 停用，明确移交在办工单',...changes},state.now);
  state.work=(requestId='work')=>state.g.status('owner')[0].workRequests.find(row=>row.id===requestId);
  state.reopen=async()=>{state.storage.close();state.storage=await Storage.open(path);open();};
  state.worker=new FixtureAdapter(join(directory,'artifacts'),{now:()=>state.now});
  state.verifier=new FixtureVerifier(join(directory,'artifacts'));
  return state;
}

test('accepted named work prevents retirement and transfers atomically with stable identity, history and idempotent replay',async t=>{
  const state=await fixture(t);state.accept();
  const source=state.team.employee(state.qa);
  const stopped=state.team.setStatus({employeeId:source.id,status:'retired',expectedVersion:source.version});
  assert.equal(stopped.status,'pending');assert.equal(stopped.employee.status,'suspended');
  assert.ok(stopped.pending.some(item=>item.kind==='work_request' && item.id==='work'));
  assert.equal(state.work().state,'blocked');assert.equal(state.work().leadStatus,'suspended');
  const before=state.storage.db.prepare('SELECT expected,max_units,deadline,acceptance_digest,responsibility_generation FROM work_requests WHERE id=?').get('work');
  assert.equal(state.transfer({expectedAssignmentVersion:99}).reason,'work_request_assignment_version_conflict');
  const result=state.transfer();assert.equal(result.status,'transferred');assert.equal(result.assignmentVersion,2);
  assert.equal(result.leadEmployeeId,state.other);assert.equal(result.readyToSchedule,true);
  assert.deepEqual(state.storage.db.prepare('SELECT expected,max_units,deadline,acceptance_digest,responsibility_generation FROM work_requests WHERE id=?').get('work'),before);
  assert.equal(state.work().id,'work');assert.equal(state.work().assignmentHistory.length,1);
  assert.equal(state.work().assignmentHistory[0].fromSnapshot.name,source.name);
  assert.equal(state.team.pendingWork(source.id).some(item=>item.kind==='work_request'),false);
  assert.equal(state.team.setStatus({employeeId:source.id,status:'retired',expectedVersion:stopped.employee.version}).status,'updated');
  await state.reopen();
  assert.equal(state.transfer().status,'duplicate');assert.equal(state.work().assignmentVersion,2);
  assert.equal(state.transfer({reason:'different payload'}).reason,'work_request_transfer_identity_conflict');
  assert.equal(state.transfer({transferId:'stale-new-transfer'}).reason,'work_request_assignment_version_conflict');
  assert.equal(state.storage.db.prepare("SELECT count(*) AS n FROM outbox WHERE type='work_request.transferred'").get().n,1);
});

test('transfer never inherits another role, project authority or unaccepted proposal',async t=>{
  const state=await fixture(t);
  const proposed=state.propose();
  assert.equal(state.transfer().reason,'work_request_transfer_requires_acceptance');
  assert.equal(state.g.respondWorkRequest('owner','work',proposed.token,'accepted'),true);
  const editor=state.team.resolveRecipient({role:'editor'}).employeeId;
  assert.equal(state.transfer({recipientId:editor}).reason,'employee_role_mismatch');
  assert.equal(state.transfer({recipientType:'team',recipientId:'operations'}).reason,'role_department_mismatch');
  assert.equal(transferWorkRequest(state.storage.db,'another',{projectId:'project',requestId:'work',transferId:'outside',
    expectedAssignmentVersion:1,recipientType:'employee',recipientId:state.other,reason:'Not my project'},state.now).status,'denied');
  state.send('PauseProject',{});
  assert.equal(state.transfer().reason,'work_request_authorization_changed');
  assert.equal(state.work().assignmentVersion,1);
  assert.equal(state.storage.db.prepare('SELECT count(*) AS n FROM work_request_assignment_transfers').get().n,0);
});

test('unlaunched queued work releases its old reservation, keeps dependencies, and rejects a late claim after transfer',async t=>{
  const state=await fixture(t);state.accept();
  const child=state.propose('follow-up',{dependencies:['work'],fromRole:'research'});
  assert.ok(child.token);
  const claim=state.g.claimExecution();assert.ok(claim);
  assert.equal(state.transfer().reason,'work_request_execution_requires_reconciliation','claimed work must first release its claim');
  state.storage.db.prepare("UPDATE dispatches SET state='queued',lease_owner=NULL,lease_expires_at=NULL WHERE id=?").run(claim.dispatchId);
  const oldTask=state.work().taskId;
  const result=state.transfer();assert.equal(result.status,'transferred');assert.equal(result.readyToSchedule,true);
  assert.equal(state.storage.db.prepare('SELECT state FROM dispatches WHERE id=?').get(claim.dispatchId).state,'cancelled');
  assert.equal(state.storage.db.prepare('SELECT state FROM tasks WHERE id=?').get(oldTask).state,'cancelled');
  assert.equal(state.storage.db.prepare('SELECT state FROM reservations WHERE dispatch_id=?').get(claim.dispatchId).state,'released');
  assert.equal(state.storage.db.prepare('SELECT state FROM local_placements WHERE dispatch_id=?').get(claim.dispatchId).state,'released');
  assert.equal(state.g.authorizeExecution(claim),false);
  assert.equal(state.work('follow-up').dependencies[0].id,'work');
  const next=state.g.claimExecution();assert.ok(next);assert.notEqual(next.dispatchId,claim.dispatchId);
  assert.equal(state.work().assignmentHistory[0].oldTaskId,oldTask);
  assert.equal(state.g.status('owner')[0].committedUnits,1,'the unlaunched reservation is replaced, not charged twice');
});

test('running, unknown and verifying work cannot transfer; settled failed work keeps consumed budget and its old execution',async t=>{
  const state=await fixture(t);state.accept();
  const claim=state.g.claimExecution();assert.equal(state.g.authorizeExecution(claim),true);
  assert.equal(state.transfer().reason,'work_request_execution_requires_reconciliation');
  assert.equal(state.g.submitExecution(claim,await state.worker.start({...claim,instruction:'failed evidence'})),true);
  assert.equal(state.transfer().reason,'work_request_execution_requires_reconciliation','independent verification is still in flight');
  const proof=state.g.nextVerification();assert.ok(proof);
  assert.equal(state.g.submitVerification(proof,await state.verifier.verify(proof)),true);
  const oldTask=state.work().taskId;assert.equal(state.work().state,'blocked');
  const result=state.transfer();assert.equal(result.status,'transferred');assert.equal(result.readyToSchedule,false);assert.equal(result.retainedTaskId,oldTask);
  assert.equal(state.work().taskId,oldTask);assert.equal(state.g.status('owner')[0].committedUnits,1);
  assert.equal(state.g.claimExecution(),undefined,'reassignment alone cannot spend a second request budget');
  state.accept('uncertain');
  const unknown=state.g.claimExecution();assert.equal(state.g.authorizeExecution(unknown),true);
  assert.equal(state.g.submitExecution(unknown,{state:'unknown'}),true);
  assert.equal(state.transfer({requestId:'uncertain',transferId:'unknown-transfer'}).reason,'work_request_execution_requires_reconciliation');
});

test('named proposal routing maps functional work roles explicitly instead of allowing cross-department recipients',async t=>{
  const state=await fixture(t),editor=state.team.resolveRecipient({role:'editor'}).employeeId;
  const token=randomBytes(32).toString('hex');
  const payload={requestId:'engineering-to-editor',goalId:'goal',fromRole:'product',toRole:'engineering',deliverable:'Scoped implementation',
    expected:'verified',evidenceDigest:'b'.repeat(64),acceptanceDigest:createHash('sha256').update(token).digest('hex'),
    deadline:90000,maxUnits:1,dependencies:[],recipientType:'employee',recipientId:editor};
  assert.equal(state.send('ProposeWorkRequest',payload,'deny').reason,'employee_role_mismatch');
  assert.equal(state.send('ProposeWorkRequest',{...payload,requestId:'operations-editor',toRole:'operations'},'allow').verdict,'allow');
  assert.equal(state.work('operations-editor').leadEmployeeId,editor);
});

test('an expired request still prevents retirement while its linked commitment remains open',async t=>{
  const state=await fixture(t);
  state.storage.db.prepare(`INSERT INTO commitments(owner_id,project_id,id,goal_id,goal_version,deliverable,due_at,created_at)
    VALUES ('owner','project','promise','goal',1,'The promised verification',1500,1000)`).run();
  const {token}=state.propose('promised-work',{commitmentId:'promise'});
  assert.equal(state.g.respondWorkRequest('owner','promised-work',token,'accepted'),true);
  state.now=90001;
  const member=state.team.employee(state.qa);
  const retirement=state.team.setStatus({employeeId:state.qa,status:'retired',expectedVersion:member.version});
  assert.equal(retirement.status,'pending');
  assert.ok(retirement.pending.some(item=>item.kind==='work_request' && item.id==='promised-work'));
  state.send('DecideCommitment',{commitmentId:'promise',disposition:'waived',reason:'Owner explicitly waives this overdue promise'});
  assert.equal(state.team.setStatus({employeeId:state.qa,status:'retired',expectedVersion:retirement.employee.version}).status,'updated');
});

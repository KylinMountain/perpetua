import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,rm,writeFile,readFile,symlink,readdir,chmod,stat} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {Storage} from '../dist/core/storage.js';
import {Governance} from '../dist/core/governance.js';
import {EmployeeTeam} from '../dist/core/employee-team.js';
import {WorkspaceRegistry,WorkspaceRegistryError} from '../dist/core/workspace-registry.js';
import {preservedAgentCall,preserveDraftFiles} from '../dist/core/content-session.js';
import {historicalDatabase,currentSchemaVersion,historicalMigrations} from './helpers/historical-storage.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const capabilities={persistent:true,historyReadable:true,resumable:true,openable:false};
const ready=result=>{assert.equal(result.status,'ready',JSON.stringify(result));return result;};
const recorded=result=>{assert.equal(result.status,'recorded',JSON.stringify(result));return result;};
const denied=(result,reason)=>{assert.equal(result.status,'denied',JSON.stringify(result));if(reason)assert.equal(result.reason,reason);};

async function fixture(t) {
  const directory=await mkdtemp(join(tmpdir(),'perpetua-workspaces-')),dataDirectory=join(directory,'state');
  await mkdir(dataDirectory);const path=join(dataDirectory,'employee.sqlite');
  const state={directory,dataDirectory,path,storage:await Storage.open(path),at:1_000_000};
  const now=()=>state.at;
  const setup=()=>{
    state.g=new Governance(state.storage,{now});state.team=new EmployeeTeam(state.storage.db,'owner',now);state.team.initializeDefaults();
    state.registry=new WorkspaceRegistry(state.storage.db,'owner',{dataDirectory,now});
  };setup();
  t.after(async()=>{state.storage.close();await rm(directory,{recursive:true,force:true});});
  state.person=role=>{const result=state.team.resolveRecipient({role});assert.equal(result.status,'resolved');return result.employeeId;};
  state.project=async(projectId,kind='code',options={})=>{
    const workspace=options.workspace ?? join(directory,projectId);
    if (!options.missing) await mkdir(workspace,{recursive:true});
    const create=state.g.command('owner',{version:1,type:'CreateProject',commandId:randomUUID(),projectId,payload:{title:projectId,workspace}});
    assert.equal(create.verdict,'allow',create.reason);
    if (options.active!==false) {
      const active=state.g.command('owner',{version:1,type:'ActivateCharter',commandId:randomUUID(),projectId,expectedVersion:1,
        payload:{purpose:'Work with scoped durable material',reportIntervalMs:60_000}});
      assert.equal(active.verdict,'allow',active.reason);
    }
    if (kind!=='code') state.storage.db.prepare('INSERT INTO project_department(owner_id,project_id,department) VALUES (?,?,?)')
      .run('owner',projectId,kind==='content'?'operations':'lab');
    return workspace;
  };
  state.input=(projectId,cwd,extra={})=>({operationId:'operation-'+randomUUID(),employeeId:state.person('engineer'),scopeKind:'project',
    projectId,taskRef:'task:'+projectId,backend:'codex',cwd,contextDigest:hash('frozen context'),capabilities,...extra});
  state.reopen=async()=>{state.storage.close();state.storage=await Storage.open(path);setup();return state.registry;};
  state.idea=(ideaId)=>state.storage.db.prepare(`INSERT INTO ideas(owner_id,id,proposed_project_id,text,version,created_at,state,updated_at)
    VALUES ('owner',?,?,?,1,?,'captured',?)`).run(ideaId,'future-'+ideaId,'Explore '+ideaId,state.at,state.at);
  state.job=(projectId,reportId,extra={})=>state.storage.db.prepare(`INSERT INTO engineering_delivery
    (owner_id,report_id,project_id,project_version,goal,state,employee_id,worktree,requested_session,attempt,attempt_count,exit_confirmed)
    VALUES ('owner',?,?,?,?,?,?,?,?,1,?,?)`).run(reportId,projectId,state.g.status('owner').find(p=>p.id===projectId).version,
      JSON.stringify({projectId,goal:'A frozen delivery'}),extra.state ?? 'done',state.person('engineer'),extra.worktree ?? null,
      extra.requestedSession?JSON.stringify(extra.requestedSession):null,extra.attemptCount ?? 0,extra.exitConfirmed ?? 1);
  return state;
}

test('the appended migration preserves a real historical database and is idempotent',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'perpetua-workspace-upgrade-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const path=join(directory,'employee.sqlite'),version=await currentSchemaVersion();
  const legacy=await historicalDatabase(path,version-1);
  legacy.prepare(`INSERT INTO employees(owner_id,id,created_at,is_default,name,department,instructions,preferred_runtime,role,updated_at)
    VALUES ('owner','legacy',1,1,'原秘书','secretary','保留原指令','dsh','secretary',1)`).run();
  legacy.prepare("INSERT INTO secretary_sessions VALUES ('owner','dsh','original-session',10,8)").run();legacy.close();
  let storage=await Storage.open(path);
  const first=storage.db.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
  assert.equal(first.length,version);assert.equal(storage.db.prepare('SELECT name FROM employees WHERE id=?').get('legacy').name,'原秘书');
  assert.equal(storage.db.prepare('SELECT session_id FROM secretary_sessions').get().session_id,'original-session');
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM workspace_locations').get().n,0,'a schema migration does not claim or create files');
  storage.close();storage=await Storage.open(path);assert.deepEqual(storage.db.prepare('SELECT * FROM schema_migrations ORDER BY version').all(),first);storage.close();
});

test('personal spaces keep stable identities and the existing secretary directory, without copying private project memory',async t=>{
  const f=await fixture(t),secretary=f.person('secretary'),engineer=f.person('engineer');
  await mkdir(join(f.dataDirectory,'secretary'));await writeFile(join(f.dataDirectory,'secretary','memory.md'),'原秘书记忆');
  const first=f.registry.employeeHome(secretary);assert.equal(first.path,join(f.dataDirectory,'secretary'));
  const workspace=await f.project('private');
  f.team.memories.record({employeeId:engineer,projectId:'private',text:'private sample',sourceRef:'test',sourceDigest:hash('private'),validUntil:f.at+60_000});
  const home=f.registry.employeeHome(engineer);assert.equal(home.path,join(f.dataDirectory,'employees',engineer));
  assert.equal((await readFile(join(home.path,'employee-profile.json'),'utf8')).includes('private sample'),false);
  const profile=f.team.employee(engineer);
  f.team.save({id:engineer,name:'Renamed',department:profile.department,instructions:profile.instructions,runtime:'claude',expectedVersion:profile.version});
  await f.reopen();assert.equal(f.registry.employeeHome(engineer).id,home.id);assert.equal(f.registry.employeeHome(engineer).path,home.path);
  assert.equal(f.registry.employeeHome(secretary).path,first.path);assert.equal(await readFile(join(first.path,'memory.md'),'utf8'),'原秘书记忆');
  assert.equal(existsSync(join(f.dataDirectory,'employees',secretary)),false);
  assert.equal(workspace,join(f.directory,'private'));
});

test('project registration preserves existing paths, supports managed non-code roots and leaves missing history unavailable',async t=>{
  const f=await fixture(t),existing=await f.project('code');await writeFile(join(existing,'original.txt'),'keep');
  const before=f.registry.overview();assert.equal(before.workspaces.length,0);assert.equal(before.projects[0].version,0);
  const registered=ready(f.registry.configureProject({operationId:'config-code',projectId:'code',kind:'code',path:existing,expectedVersion:0})).workspace;
  assert.equal(registered.path,existing);assert.equal(await readFile(join(existing,'original.txt'),'utf8'),'keep');
  assert.deepEqual(f.registry.configureProject({operationId:'config-code',projectId:'code',kind:'code',path:existing,expectedVersion:0}).workspace,registered);
  await f.project('newsletter','content');
  const content=ready(f.registry.configureProject({projectId:'newsletter',kind:'content',expectedVersion:0})).workspace;
  assert.equal(content.path,join(f.dataDirectory,'projects','newsletter'));assert.equal(content.managed,true);assert.equal(existsSync(join(content.path,'.git')),false);
  await f.project('missing','code',{missing:true});
  const missing=f.registry.projectDirectory('missing');assert.equal(missing.available,false);assert.equal(existsSync(missing.path),false);
  denied(f.registry.beginSession(f.input('missing',missing.path)),'workspace_unavailable');
  denied(f.registry.configureProject({projectId:'newsletter',kind:'content',nodeId:'another-node',expectedVersion:content.version}),'unsupported_remote_node');
  denied(f.registry.configureProject({projectId:'code',kind:'code',path:join(f.directory,'other'),expectedVersion:registered.version}),'workspace_migration_required');
});

test('Idea evidence survives scratch cleanup, parking and restart and belongs only to its lab scope',async t=>{
  const f=await fixture(t);await f.project('lab','lab');await f.project('other-lab','lab');f.idea('idea');
  assert.equal(existsSync(join(f.directory,'lab','ideas','idea')),false,'capture did not need a directory');
  const root=f.registry.ideaDirectory('lab','idea');assert.equal(root.path,join(f.directory,'lab','ideas','idea'));
  const researcher=f.person('researcher'),input=f.input('lab',root.path,{employeeId:researcher,scopeKind:'idea',ideaId:'idea',taskRef:'exploration:one'});
  const call=ready(f.registry.beginSession(input));
  const artifact=f.registry.saveArtifact({operationId:'saved-report',projectId:'lab',ideaId:'idea',employeeId:researcher,
    sessionRef:call.session.id,taskRef:input.taskRef,relativePath:'explorations/one/v1/report.json',content:'{"facts":["source"]}',mediaType:'application/json',sourceRef:'https://example.test/source'});
  const manifest=f.registry.manifest(root.id);assert.equal(manifest.body.files[0].digest,artifact.digest);
  const second=f.registry.saveArtifact({operationId:'saved-notes',projectId:'lab',ideaId:'idea',employeeId:researcher,
    sessionRef:call.session.id,taskRef:input.taskRef,relativePath:'explorations/one/v1/notes.md',content:'notes',mediaType:'text/markdown'});
  const grown=f.registry.manifest(root.id);
  assert.deepEqual(grown.body.files.map(file=>file.id).sort(),[artifact.id,second.id].sort(),'the list follows the artifacts');
  assert.notEqual(grown.digest,manifest.digest);
  assert.equal(f.storage.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='workspace_artifact_manifests'").get(),undefined,
    'no copy of the list is stored');
  const scratch=join(f.directory,'scratch');await mkdir(scratch);await writeFile(join(scratch,'temporary'),'temporary');await rm(scratch,{recursive:true});
  f.storage.db.prepare("UPDATE ideas SET state='parked',version=version+1 WHERE id='idea'").run();
  await f.reopen();assert.equal(f.registry.readArtifact(artifact.id).content,'{"facts":["source"]}');
  assert.equal(f.registry.ideaDirectory('lab','idea').id,root.id);
  assert.throws(()=>f.registry.ideaDirectory('other-lab','idea'),/idea_workspace_scope_conflict/);
  assert.equal(new WorkspaceRegistry(f.storage.db,'other',{dataDirectory:join(f.directory,'other-state')}).readArtifact(artifact.id).reason,'artifact_not_found');
});

test('canonical boundaries reject symlink escapes, hostile artifact paths and evidence tampering',async t=>{
  const f=await fixture(t),root=await f.project('project'),outside=join(f.directory,'outside');await mkdir(outside);
  f.registry.projectDirectory('project');await symlink(outside,join(root,'link'),'dir');
  for(const relativePath of ['../escape','/absolute','link/escape','a/../../escape','a\\escape']) {
    assert.throws(()=>f.registry.saveArtifact({operationId:'bad-'+hash(relativePath),projectId:'project',relativePath,content:'must not escape'}),WorkspaceRegistryError);
  }
  assert.deepEqual(await readdir(outside),[]);
  const evidence=f.registry.saveArtifact({operationId:'valid',projectId:'project',relativePath:'evidence/output.txt',content:'original'});
  await writeFile(evidence.path,'tampered');denied(f.registry.readArtifact(evidence.id),'artifact_digest_mismatch');
  await rm(evidence.path);await symlink(join(outside,'secret'),evidence.path);await writeFile(join(outside,'secret'),'private');
  denied(f.registry.readArtifact(evidence.id));assert.equal(f.registry.artifact(evidence.id).available,false);
  denied(f.registry.readArtifact(join(outside,'secret')),'artifact_not_found');
});

test('native receipt and output replay survive restart without re-running the business operation',async t=>{
  const f=await fixture(t),root=await f.project('project'),input=f.input('project',root,{operationId:'same-operation',contextSnapshot:{at:1}});
  const first=ready(f.registry.beginSession(input));ready(f.registry.markLaunching(first.session.id,{operationId:input.operationId}));
  recorded(f.registry.recordNative(first.session.id,{operationId:input.operationId,nativeSessionId:'thread-1',cwd:root,capabilities}));
  const output=f.registry.saveArtifact({operationId:'output',projectId:'project',sessionRef:first.session.id,relativePath:'evidence/output.txt',content:'completed once'});
  recorded(f.registry.finishSession(first.session.id,{operationId:input.operationId,outcome:'completed',outputRef:output.id,evidence:{call:1}}));
  await f.reopen();const replay=f.registry.beginSession({...input,contextSnapshot:{at:999}});assert.equal(replay.status,'replayed');
  assert.equal(replay.receipt.outputRef,output.id);assert.equal(f.registry.readArtifact(replay.receipt.outputRef).content,'completed once');
  denied(f.registry.beginSession({...input,taskRef:'different-owner-intent'}),'operation_payload_conflict');
  const next=ready(f.registry.beginSession({...input,operationId:'second-call',attempt:2}));assert.equal(next.session.id,first.session.id);assert.equal(next.session.nativeSessionId,'thread-1');
});

test('prepared calls may retry; a launch without a receipt remains unknown until explicit evidence confirms stop',async t=>{
  const f=await fixture(t),root=await f.project('project'),input=f.input('project',root,{operationId:'interrupted'});
  let prepared=ready(f.registry.beginSession(input));await f.reopen();assert.equal(f.registry.recoverLaunching().recovered,0);
  prepared=ready(f.registry.beginSession(input));ready(f.registry.markLaunching(prepared.session.id,{operationId:input.operationId}));
  await f.reopen();assert.equal(f.registry.recoverLaunching().recovered,1);assert.equal(f.registry.beginSession(input).status,'waiting');
  assert.equal(f.registry.beginSession({...input,operationId:'must-not-duplicate'}).reason,'session_result_unknown');
  denied(f.registry.finishSession(prepared.session.id,{operationId:input.operationId,outcome:'not_started'}),'session_reconciliation_required');
  denied(f.registry.reconcileSession(prepared.session.id,{operationId:input.operationId,processStopped:false,evidence:'Unverified'}),'process_stop_evidence_required');
  denied(f.registry.reconcileSession(prepared.session.id,{operationId:'other',processStopped:true,evidence:'Stopped'}),'session_operation_mismatch');
  recorded(f.registry.recordNative(prepared.session.id,{operationId:input.operationId,nativeSessionId:'recovered-id',capabilities}));
  recorded(f.registry.reconcileSession(prepared.session.id,{operationId:input.operationId,processStopped:true,evidence:'Backend confirms the exact worker exited.'}));
  assert.equal(f.registry.beginSession(input).status,'replayed');assert.equal(f.registry.session(prepared.session.id).state,'available');
  assert.equal(f.storage.db.prepare('SELECT count(*) AS n FROM dispatches').get().n,0,'session reconciliation does not dispatch or settle domain work');
});

test('late reconciliation requires the output of the exact attempt even when both attempts reuse one native session',async t=>{
  const f=await fixture(t),root=await f.project('project');
  const input=f.input('project',root,{operationId:'exact-operation-1',attempt:1});
  const first=ready(f.registry.beginSession(input));
  const sessionRef=first.session.id;
  ready(f.registry.markLaunching(sessionRef,{operationId:input.operationId}));
  recorded(f.registry.recordNative(sessionRef,{operationId:input.operationId,nativeSessionId:'reused-native',cwd:root,capabilities}));
  const saved=(operationId,relativePath,content)=>f.registry.saveArtifact({
    operationId,projectId:'project',sessionRef,relativePath:'evidence/'+relativePath,content,
  });
  const previous=saved(input.operationId+':output','first.txt','old result from attempt 1');
  recorded(f.registry.finishSession(sessionRef,{operationId:input.operationId,outcome:'completed',outputRef:previous.id}));

  const operationId='exact-operation-2';
  const second=ready(f.registry.beginSession({...input,operationId,attempt:2}));
  assert.equal(second.session.id,sessionRef);
  assert.equal(second.session.nativeSessionId,'reused-native');
  ready(f.registry.markLaunching(sessionRef,{operationId}));
  await f.reopen();
  assert.equal(f.registry.recoverLaunching().recovered,1);
  const proof={operationId,processStopped:true,outcome:'completed',evidence:'Fixture: exact terminal result for attempt 2'};
  denied(f.registry.reconcileSession(sessionRef,{...proof,outputRef:previous.id}),'session_output_operation_mismatch');
  const wrongKind=saved(operationId+':input','input.txt','prompt for this exact attempt, not its result');
  denied(f.registry.reconcileSession(sessionRef,{...proof,outputRef:wrongKind.id}),'session_output_operation_mismatch');
  const prefixOnly=saved(operationId+':other-attempt:output','mismatch.txt','unrecognized derived operation');
  denied(f.registry.reconcileSession(sessionRef,{...proof,outputRef:prefixOnly.id}),'session_output_operation_mismatch');
  assert.equal(f.registry.session(sessionRef).uses.find(use=>use.operationId===operationId).state,'unknown');
  assert.equal(f.registry.session(sessionRef).uses.find(use=>use.operationId===input.operationId).receipt.outputRef,previous.id);

  const current=saved(operationId+':'+sessionRef+':output','second.txt','exact result from attempt 2');
  const accepted=recorded(f.registry.reconcileSession(sessionRef,{...proof,outputRef:current.id}));
  assert.equal(accepted.receipt.outputRef,current.id);
  assert.deepEqual(recorded(f.registry.reconcileSession(sessionRef,{...proof,outputRef:current.id})).receipt,accepted.receipt);
  assert.equal(f.registry.session(sessionRef).state,'available');
});

test('known-not-started calls retry the same intent while busy and unknown calls cannot bypass their writer',async t=>{
  const f=await fixture(t),root=await f.project('project'),input=f.input('project',root,{operationId:'quota-later'});
  const first=ready(f.registry.beginSession(input));recorded(f.registry.finishSession(first.session.id,{operationId:input.operationId,outcome:'not_started',reason:'quota'}));
  assert.equal(ready(f.registry.beginSession(input)).session.id,first.session.id);
  ready(f.registry.markLaunching(first.session.id,{operationId:input.operationId}));
  assert.equal(f.registry.markLaunching(first.session.id,{operationId:input.operationId}).status,'waiting');
  assert.equal(f.registry.beginSession({...input,operationId:'parallel',mode:'new'}).reason,'session_busy');
  recorded(f.registry.finishSession(first.session.id,{operationId:input.operationId,outcome:'not_started',reason:'desktop_session_locked_before_prompt'}));
  assert.equal(f.registry.beginSession(input).status,'ready');
});

test('owner coordination and cross-project sessions cannot borrow another employee or task context',async t=>{
  const f=await fixture(t),root=await f.project('a'),other=await f.project('b'),input=f.input('a',root,{operationId:'a-one'});
  const first=ready(f.registry.beginSession(input));ready(f.registry.markLaunching(first.session.id,{operationId:input.operationId}));
  recorded(f.registry.recordNative(first.session.id,{operationId:input.operationId,nativeSessionId:'shared-native',capabilities}));
  recorded(f.registry.finishSession(first.session.id,{operationId:input.operationId,outcome:'completed',evidence:{text:'done'}}));
  denied(f.registry.beginSession({...f.input('b',other),sessionRef:first.session.id,mode:'resume'}),'session_scope_conflict');
  denied(f.registry.beginSession({...input,operationId:'steal',employeeId:f.person('qa'),sessionRef:first.session.id}),'session_scope_conflict');
  denied(f.registry.beginSession({...input,operationId:'escape',cwd:other}),'session_cwd_outside_scope');
  denied(f.registry.beginSession({...input,operationId:'owner-bypass',scopeKind:'owner',projectId:undefined}),'invalid_owner_coordination_scope');
  denied(f.registry.beginSession({...input,operationId:'self-review',independentReview:true,authorEmployeeId:input.employeeId}),'independent_reviewer_required');
  const parallel=ready(f.registry.beginSession(f.input('b',other,{operationId:'b-call',taskRef:input.taskRef})));
  ready(f.registry.markLaunching(parallel.session.id,{operationId:'b-call'}));
  denied(f.registry.recordNative(parallel.session.id,{operationId:'b-call',nativeSessionId:'shared-native',capabilities}),'native_session_scope_conflict');
});

test('changed employee memory creates a fresh context and revoked workers cannot launch an old preparation',async t=>{
  const f=await fixture(t),root=await f.project('project'),employeeId=f.person('engineer');
  const memory=f.team.memories.record({employeeId,text:'Old note',sourceRef:'owner',sourceDigest:hash('Old note'),validUntil:f.at+60_000});
  const input=f.input('project',root,{operationId:'before-withdraw'}),first=ready(f.registry.beginSession(input));
  ready(f.registry.markLaunching(first.session.id,{operationId:input.operationId}));
  recorded(f.registry.recordNative(first.session.id,{operationId:input.operationId,nativeSessionId:'old-context',capabilities}));
  recorded(f.registry.finishSession(first.session.id,{operationId:input.operationId,outcome:'completed'}));
  f.team.memories.withdraw({employeeId,memoryId:memory.memoryId});
  const second=ready(f.registry.beginSession({...input,operationId:'after-withdraw'}));assert.notEqual(second.session.id,first.session.id);
  assert.equal(second.session.predecessorSessionRef,first.session.id);assert.equal(second.session.nativeSessionId,null);
  const profile=f.team.employee(employeeId);f.team.setStatus({employeeId,status:'suspended',expectedVersion:profile.version});
  denied(f.registry.markLaunching(second.session.id,{operationId:'after-withdraw'}),'employee_suspended');
});

test('a known unstarted operation can rebuild changed context without abandoning its business intent or reviving old memory',async t=>{
  const f=await fixture(t),root=await f.project('project'),employeeId=f.person('engineer');
  const memory=f.team.memories.record({employeeId,text:'Withdraw this before execution',sourceRef:'owner',sourceDigest:hash('old'),validUntil:f.at+60_000});
  const input=f.input('project',root,{operationId:'quota-wait'}),first=ready(f.registry.beginSession(input));
  recorded(f.registry.finishSession(first.session.id,{operationId:input.operationId,outcome:'not_started',reason:'quota'}));
  f.team.memories.withdraw({employeeId,memoryId:memory.memoryId});
  const fresh=ready(f.registry.beginSession({...input,contextDigest:hash('current prompt without the withdrawn note')}));
  assert.notEqual(fresh.session.id,first.session.id);assert.equal(fresh.session.predecessorSessionRef,first.session.id);
  assert.equal(fresh.session.nativeSessionId,null);assert.equal(f.registry.session(first.session.id).state,'unavailable');
  ready(f.registry.markLaunching(fresh.session.id,{operationId:input.operationId}));
  recorded(f.registry.finishSession(fresh.session.id,{operationId:input.operationId,outcome:'completed',evidence:{text:'one authorized execution'}}));
  assert.equal(f.registry.beginSession({...input,contextDigest:hash('subsequently refreshed')}).status,'replayed');
});

test('legacy secretary adoption uses its recorded identity and discovery never guesses a historical employee',async t=>{
  const f=await fixture(t),secretary=f.person('secretary'),home=f.registry.employeeHome(secretary);
  f.storage.db.prepare('INSERT INTO secretary_sessions VALUES (?,?,?,?,?)').run('owner','dsh','old-secretary',1,30);
  const adopted=f.registry.adoptSecretarySession(secretary,{backend:'dsh',nativeSessionId:'old-secretary',cwd:home.path,capabilities});
  assert.equal(adopted.nativeSessionId,'old-secretary');
  const input=f.input(undefined,home.path,{operationId:'message:one',scopeKind:'owner',employeeId:secretary,taskRef:'secretary:'+secretary,backend:'dsh'});
  const continued=ready(f.registry.beginSession(input));assert.equal(continued.session.id,adopted.id);assert.equal(continued.session.nativeSessionId,'old-secretary');
  denied(f.registry.adoptSecretarySession(f.person('engineer'),{backend:'dsh',nativeSessionId:'old-secretary',cwd:home.path}),'invalid_owner_coordination_scope');
  const path=await f.project('historical');
  const historical=f.registry.recordHistory({backend:'codex',nativeSessionId:'owners-conversation',cwd:path,sourceRef:'native-index'});
  assert.equal(historical.scopeKind,'unassigned');assert.equal(historical.employeeId,null);assert.equal(historical.projectId,null);
  assert.equal(f.registry.recordHistory({backend:'codex',nativeSessionId:'owners-conversation',cwd:path,sourceRef:'native-index'}).id,historical.id);
});

test('existing engineering worktrees outside the root require recorded project provenance',async t=>{
  const f=await fixture(t),root=await f.project('project'),worktree=join(f.directory,'linked-checkout');await mkdir(worktree);
  denied(f.registry.beginSession(f.input('project',worktree)),'session_cwd_outside_scope');
  f.job('project','work-1',{worktree,state:'running',attemptCount:1,exitConfirmed:0});
  const directory=f.registry.registerExecutionDirectory({projectId:'project',path:worktree,purpose:'execution'});assert.equal(directory.parentId,f.registry.projectDirectory('project').id);
  assert.equal(f.registry.beginSession(f.input('project',worktree)).status,'ready');
  assert.equal(f.registry.projectDirectory('project').path,root);
});

test('managed evidence is outside engineering code and every artifact operation is immutable',async t=>{
  const f=await fixture(t),root=await f.project('project');await writeFile(join(root,'source.ts'),'export const value=1;');
  const before=await readdir(root);
  const input={operationId:'engineering-output',projectId:'project',storage:'registry',relativePath:'work-1/attempt-1/output.txt',content:'done'};
  const saved=f.registry.saveArtifact(input);assert.equal(saved.path,join(f.dataDirectory,'workspace-evidence','project','work-1','attempt-1','output.txt'));
  assert.deepEqual(await readdir(root),before);assert.equal(f.registry.saveArtifact(input).id,saved.id);
  assert.throws(()=>f.registry.saveArtifact({...input,content:'different'}),/operation_payload_conflict/);
  assert.throws(()=>f.registry.saveArtifact({...input,operationId:'other',content:'different'}),/artifact_path_conflict/);
});

test('owner coordination materials preserve complete long output only within the assigned employee session',async t=>{
  const f=await fixture(t),employeeId=f.person('secretary'),home=f.registry.employeeHome(employeeId),taskRef='secretary:'+employeeId;
  const input=f.input(undefined,home.path,{operationId:'owner-long-answer',employeeId,scopeKind:'owner',taskRef,backend:'dsh'});
  const prepared=ready(f.registry.beginSession(input));ready(f.registry.markLaunching(prepared.session.id,{operationId:input.operationId}));
  const content='完整回答。'.repeat(50_000),scope={operationId:'owner-output',storage:'employee',employeeId,sessionRef:prepared.session.id,
    taskRef,relativePath:'sessions/'+prepared.session.id+'/output.txt',content};
  const artifact=f.registry.saveArtifact(scope);
  assert.equal(artifact.projectId,null);assert.equal(artifact.path,join(home.path,scope.relativePath));
  recorded(f.registry.finishSession(prepared.session.id,{operationId:input.operationId,outcome:'completed',outputRef:artifact.id}));
  await f.reopen();assert.equal(f.registry.readArtifact(artifact.id).content,content);assert.equal(f.registry.beginSession(input).receipt.outputRef,artifact.id);
  const project=await f.project('project'),other=ready(f.registry.beginSession(f.input('project',project)));
  assert.throws(()=>f.registry.saveArtifact({...scope,operationId:'foreign-session',sessionRef:other.session.id}),/artifact_session_scope_conflict/);
  assert.throws(()=>f.registry.saveArtifact({...scope,operationId:'foreign-employee',employeeId:f.person('engineer')}),/artifact_session_scope_conflict/);
  assert.throws(()=>f.registry.saveArtifact({...scope,operationId:'project-bypass',projectId:'project'}),/owner_artifact_scope_required/);
  assert.throws(()=>f.registry.saveArtifact({...scope,operationId:'missing-project',storage:'registry'}),/artifact_project_required/);
});

test('migration refuses prepared or legacy in-flight work and preserves artifact history on an explicit verified copy',async t=>{
  const f=await fixture(t),root=await f.project('project'),workspace=f.registry.projectDirectory('project');
  const artifact=f.registry.saveArtifact({operationId:'material',projectId:'project',relativePath:'materials/source.txt',content:'stable source'});
  const input=f.input('project',root,{operationId:'prepared'}),call=ready(f.registry.beginSession(input));
  const move={projectId:'project',expectedVersion:workspace.version,operationId:'move',destination:join(f.directory,'new-project'),mode:'copy'};
  denied(f.registry.migrateProject(move),'workspace_has_pending_execution');
  ready(f.registry.markLaunching(call.session.id,{operationId:input.operationId}));recorded(f.registry.finishSession(call.session.id,{operationId:input.operationId,outcome:'failed'}));
  f.job('project','legacy-running',{state:'running',attemptCount:1,exitConfirmed:0});
  denied(f.registry.migrateProject(move),'workspace_has_pending_execution');
  f.storage.db.prepare("UPDATE engineering_delivery SET state='done',exit_confirmed=1 WHERE report_id='legacy-running'").run();
  const moved=ready(f.registry.migrateProject(move));assert.equal(moved.workspace.path,move.destination);assert.equal(moved.workspace.version,workspace.version+1);
  assert.deepEqual(moved.projectMigration,{fromVersion:2,toVersion:3,source:root,destination:move.destination});
  assert.deepEqual(f.registry.migrationVersions('project',2,3),[3]);assert.deepEqual(f.registry.migrationVersions('project',3,4),[]);
  assert.equal(await readFile(join(root,'materials','source.txt'),'utf8'),'stable source','copy retains the original');
  assert.equal(f.registry.readArtifact(artifact.id).content,'stable source');assert.equal(f.registry.artifact(artifact.id).path,join(move.destination,'materials','source.txt'));
  assert.equal(f.registry.session(call.session.id).cwd,root,'old native cwd is never silently retargeted');assert.equal(f.registry.session(call.session.id).state,'unavailable');
  assert.equal(f.registry.resolveProjectPath('project',join(root,'materials')),join(move.destination,'materials'));
  assert.equal(f.registry.manifest(workspace.id).body.root,move.destination);
  assert.equal(f.registry.migrateProject(move).workspace.version,moved.workspace.version,'same move intent replays without another version bump');
  await f.reopen();assert.equal(f.registry.readArtifact(artifact.id).content,'stable source');
  assert.equal(f.storage.db.prepare('SELECT count(*) AS n FROM workspace_location_history WHERE workspace_id=?').get(workspace.id).n,1);
});

test('explicit cancellation closes only an unstarted intent and cannot clear an unknown writer',async t=>{
  const f=await fixture(t),root=await f.project('project'),input=f.input('project',root,{operationId:'cancel-before-launch'});
  const call=ready(f.registry.beginSession(input));recorded(f.registry.cancelPrepared(call.session.id,{operationId:input.operationId,reason:'Original work request was cancelled.'}));
  assert.equal(f.registry.pendingProject('project').some(item=>item.kind==='session'),false);
  const replay=f.registry.beginSession(input);assert.equal(replay.status,'replayed');assert.equal(replay.receipt.outcome,'not_started');
  const next=ready(f.registry.beginSession({...input,operationId:'later'}));ready(f.registry.markLaunching(next.session.id,{operationId:'later'}));f.registry.recoverLaunching();
  denied(f.registry.cancelPrepared(next.session.id,{operationId:'later',reason:'Cannot assume exit.'}),'session_not_prepared');
});

test('path-dependent Git worktree pointers are refused rather than copied into a falsely usable workspace',async t=>{
  const f=await fixture(t),root=await f.project('project'),workspace=f.registry.projectDirectory('project');
  await writeFile(join(root,'.git'),'gitdir: /old/path/.git/worktrees/linked\n');
  denied(f.registry.migrateProject({projectId:'project',expectedVersion:workspace.version,operationId:'unsafe-git-move',destination:join(f.directory,'new-location'),mode:'copy'}),
    'git_worktree_migration_requires_repair');
  assert.equal(f.registry.projectDirectory('project').path,root);assert.equal(existsSync(join(f.directory,'new-location')),false);
});

test('a regular Git root copy retains empty Git directories and executable file modes',async t=>{
  const f=await fixture(t),root=await f.project('project'),workspace=f.registry.projectDirectory('project');
  execFileSync('git',['init','--quiet',root]);
  await mkdir(join(root,'empty-material-directory'));
  await writeFile(join(root,'check.sh'),'#!/bin/sh\nexit 0\n');await chmod(join(root,'check.sh'),0o755);
  const destination=join(f.directory,'copied-repo');
  ready(f.registry.migrateProject({projectId:'project',expectedVersion:workspace.version,operationId:'regular-git-move',destination,mode:'copy'}));
  assert.equal(execFileSync('git',['-C',destination,'rev-parse','--show-toplevel'],{encoding:'utf8'}).trim(),destination);
  assert.equal((await stat(join(destination,'check.sh'))).mode&0o777,0o755);
  assert.equal((await stat(join(destination,'empty-material-directory'))).isDirectory(),true);
  assert.equal((await stat(join(destination,'.git','objects','pack'))).isDirectory(),true);
});

test('a task-scoped overview does not present unrelated employee spaces and project directories as task material',async t=>{
  const f=await fixture(t),a=await f.project('a'),b=await f.project('b');
  f.registry.projectDirectory('a');f.registry.projectDirectory('b');f.registry.employeeHome(f.person('engineer'));f.registry.employeeHome(f.person('editor'));
  const first=ready(f.registry.beginSession(f.input('a',a,{taskRef:'engineering:first'})));
  ready(f.registry.beginSession(f.input('b',b,{employeeId:f.person('editor'),taskRef:'draft:second'})));
  const scoped=f.registry.overview({sessionRef:first.session.id});assert.deepEqual(scoped.workspaces.map(item=>item.projectId),['a']);
  assert.deepEqual(scoped.personalSpaces.map(item=>item.employeeId),[f.person('engineer')]);assert.equal(scoped.projects.length,1);
  assert.equal(f.registry.overview({taskRef:'missing'}).workspaces.length,0);
});

test('a populated project cannot silently switch to managed storage on first registration',async t=>{
  const f=await fixture(t),original=await f.project('existing-content','content');
  await writeFile(join(original,'published.md'),'original authored content');
  denied(f.registry.configureProject({projectId:'existing-content',kind:'content',expectedVersion:0}),
    'workspace_migration_required');
  assert.equal(f.storage.db.prepare('SELECT workspace FROM projects WHERE id=?').get('existing-content').workspace,original);
  assert.equal(await readFile(join(original,'published.md'),'utf8'),'original authored content');
  const registered=ready(f.registry.configureProject({projectId:'existing-content',kind:'content',path:original,expectedVersion:0})).workspace;
  const target=join(f.dataDirectory,'projects','existing-content');
  const migrated=ready(f.registry.migrateProject({projectId:'existing-content',expectedVersion:registered.version,
    operationId:'explicit-content-migration',destination:target,mode:'copy'}));
  assert.equal(migrated.workspace.path,target);
  assert.equal(await readFile(join(target,'published.md'),'utf8'),'original authored content');
  assert.equal(f.registry.resolveProjectPath('existing-content',original),target);
});

test('copy merges into a populated directory and retains unrelated entries and modes',async t=>{
  const f=await fixture(t),source=await f.project('content','content');
  const target=join(f.directory,'published-archive');
  await mkdir(join(source,'drafts'));
  await mkdir(join(target,'drafts'),{recursive:true});
  await chmod(join(target,'drafts'),0o750);
  await writeFile(join(target,'drafts','shared.md'),'shared',{mode:0o640});
  await writeFile(join(source,'drafts','shared.md'),'shared',{mode:0o600});
  await writeFile(join(source,'drafts','new.md'),'new draft',{mode:0o640});
  await writeFile(join(target,'published.md'),'archived draft');
  await symlink('published.md',join(target,'archive-link'));
  const old=ready(f.registry.configureProject({projectId:'content',kind:'content',path:source,expectedVersion:0})).workspace;
  const result=ready(f.registry.migrateProject({projectId:'content',expectedVersion:old.version,
    operationId:'merge-archive',destination:target,mode:'copy'}));
  assert.equal(result.workspace.path,target);
  assert.equal(await readFile(join(target,'drafts','new.md'),'utf8'),'new draft');
  assert.equal(await readFile(join(target,'archive-link'),'utf8'),'archived draft');
  assert.equal((await stat(join(target,'drafts'))).mode&0o777,0o750);
  assert.equal((await stat(join(target,'drafts','shared.md'))).mode&0o777,0o640);
  assert.equal((await stat(join(target,'drafts','new.md'))).mode&0o777,0o640);
  assert.equal(await readFile(join(source,'drafts','new.md'),'utf8'),'new draft');
});

test('copy detects a destination conflict before publishing other files',async t=>{
  const f=await fixture(t),source=await f.project('content','content');
  const target=join(f.directory,'published-archive');await mkdir(target);
  await writeFile(join(source,'a-new.md'),'new draft');
  await writeFile(join(source,'z-conflict.md'),'source draft');
  await writeFile(join(target,'z-conflict.md'),'archived draft');
  const old=ready(f.registry.configureProject({projectId:'content',kind:'content',path:source,expectedVersion:0})).workspace;
  denied(f.registry.migrateProject({projectId:'content',expectedVersion:old.version,
    operationId:'merge-conflicting-archive',destination:target,mode:'copy'}),'workspace_migration_destination_conflict');
  assert.deepEqual(await readdir(target),['z-conflict.md']);
  assert.equal(await readFile(join(target,'z-conflict.md'),'utf8'),'archived draft');
  assert.equal(f.registry.projectDirectory('content').path,source);
});

test('a Git-backed content project stores private prompts and inputs outside its checkout',async t=>{
  const f=await fixture(t),root=await f.project('git-content','content'),editor=f.person('editor');
  execFileSync('git',['init','--quiet',root]);
  const secret='NEVER_COMMIT_PERSONAL_EMPLOYEE_MEMORY';
  const cwd=join(root,'drafts','draft-one');await mkdir(cwd,{recursive:true});
  const text=await preservedAgentCall({
    registry:f.registry,
    session:{operationId:'private-invocation',employeeId:editor,scopeKind:'project',projectId:'git-content',
      taskRef:'draft:private',executionRef:'private-invocation',attempt:1,backend:'codex',cwd,contextDigest:hash(secret)},
    relativePath:'draft-history/draft-one',prompt:'Write an article. '+secret,
    input:{employee:{memories:[secret]},sources:[secret]},
    admit:invoke=>invoke(()=>{}),
    invoke:async(_turn,record)=>{record('{"type":"thread.started","thread_id":"private-invocation"}');return 'finished';},
  });
  assert.equal(text,'finished');
  const indexed=f.registry.artifacts({taskRef:'draft:private'});
  assert.ok(indexed.some(item=>item.relativePath.endsWith('/input.json')));
  assert.ok(indexed.some(item=>item.relativePath.endsWith('/prompt.txt')));
  assert.ok(indexed.every(item=>!item.path.startsWith(root+'/')), 'no private session material enters the project checkout');
  assert.deepEqual((await readdir(cwd)),[]);
  assert.equal(execFileSync('git',['-C',root,'ls-files','--others','--exclude-standard'],{encoding:'utf8'}),'');
  const output=indexed.find(item=>item.relativePath.endsWith('/output.txt'));
  assert.equal(f.registry.readArtifact(output.id).content,'finished');
});

test('a content call whose agent process exited ends failed; one that may still run stays unknown and blocks the folder',async t=>{
  const f=await fixture(t),root=await f.project('exit-content','content'),editor=f.person('editor');
  const call=(id,invoke)=>preservedAgentCall({registry:f.registry,
    session:{operationId:id,employeeId:editor,scopeKind:'project',projectId:'exit-content',taskRef:'review:'+id,executionRef:id,
      attempt:1,backend:'codex',cwd:root,contextDigest:hash(id)},
    relativePath:'review-history/'+id,prompt:'Review.',input:{},admit:run=>run(()=>{}),invoke});
  const exited=Object.defineProperty(new Error('Command failed: agent exited 1'),'processExited',{value:true});
  await assert.rejects(call('exited',async()=>{throw exited;}),/Command failed/);
  assert.equal(f.registry.sessions({taskRef:'review:exited'})[0].state,'available');
  assert.equal(f.registry.pendingProject('exit-content').length,0,'an exited agent does not hold the folder');
  await assert.rejects(call('lost',async()=>{throw new Error('connection to the agent was lost');}),/lost/);
  assert.equal(f.registry.sessions({taskRef:'review:lost'})[0].state,'unknown');
  assert.deepEqual(f.registry.pendingProject('exit-content').map(item=>item.kind),['session']);
});

test('filtered material listings do not eagerly hash content, but explicit reads verify the stored digest',async t=>{
  const f=await fixture(t);await f.project('first');await f.project('second');
  const first=f.registry.saveArtifact({operationId:'first-artifact',projectId:'first',storage:'registry',
    relativePath:'data/secret.txt',content:'original'});
  const second=f.registry.saveArtifact({operationId:'second-artifact',projectId:'second',storage:'registry',
    relativePath:'data/other.txt',content:'other'});
  assert.deepEqual(f.registry.artifacts({projectId:'first'}).map(item=>item.id),[first.id]);
  assert.deepEqual(f.registry.artifacts({projectId:'second'},1).map(item=>item.id),[second.id]);
  await writeFile(first.path,'tampered');
  assert.equal(f.registry.artifacts({projectId:'first'},1).length,1,'metadata refresh remains bounded and does not read full files');
  assert.equal(f.registry.readArtifact(first.id).status,'denied','an explicit read still checks the full digest');
});

test('retiring the old default secretary cannot assign fresh project responsibility back to that employee',async t=>{
  const f=await fixture(t);
  const original=f.person('secretary');
  const replacement=f.team.save({name:'Replacement secretary',department:'secretary',role:'secretary',
    instructions:'Serve the owner without inheriting the previous employee session',runtime:'codex'});
  assert.ok(replacement);
  assert.equal(f.team.setRoleDefault({role:'secretary',employeeId:replacement,enabled:true}),true);
  const originalProfile=f.team.employee(original);
  const retired=f.team.setStatus({employeeId:original,status:'retired',expectedVersion:originalProfile.version});
  assert.equal(retired.status,'updated');
  assert.equal(f.storage.db.prepare('SELECT is_default FROM employees WHERE id=?').get(original).is_default,1,
    'retiring an employee does not rewrite historical identity flags');
  await f.project('post-retirement');
  const responsibility=f.storage.db.prepare('SELECT employee_id FROM responsibilities WHERE owner_id=? AND project_id=?')
    .get('owner','post-retirement');
  assert.equal(responsibility.employee_id,replacement);
  assert.notEqual(responsibility.employee_id,original);
});

test('a finished department call that ended unknown does not block migration, while a held call still does',async t=>{
  const f=await fixture(t);await f.project('project');const workspace=f.registry.projectDirectory('project');
  const call=state=>f.storage.db.prepare("INSERT INTO department_calls VALUES (?,?,?,?,?,?,?,NULL,NULL,'2026-01-01')")
    .run('call-'+state,'owner','project','operations.topics','codex',state,f.at);
  call('unknown');
  assert.equal(f.registry.pendingProject('project').some(item=>item.kind==='department_call'),false);
  call('held');
  assert.deepEqual(f.registry.pendingProject('project').filter(item=>item.kind==='department_call').map(item=>item.id),['call-held']);
  const move={projectId:'project',expectedVersion:workspace.version,operationId:'move-after-failed-call',destination:join(f.directory,'moved'),mode:'copy'};
  denied(f.registry.migrateProject(move),'workspace_has_pending_execution');
  f.storage.db.prepare("UPDATE department_calls SET state='unknown' WHERE id='call-held'").run();
  ready(f.registry.migrateProject(move));
});

test('a review that finished unknown does not block migration, while a running review still does',async t=>{
  const f=await fixture(t);await f.project('project');const workspace=f.registry.projectDirectory('project');
  f.storage.db.prepare(`INSERT INTO operations_drafts(owner_id,project_id,directive_id,report_id,option_id,state,directory,started_at,finished_at)
    VALUES ('owner','project','draft','report','option','written',?,?,?)`).run(join(f.directory,'draft'),f.at,f.at);
  const review=(id,state,finishedAt)=>f.storage.db.prepare(`INSERT INTO content_reviews(owner_id,draft_id,review_id,state,agent,package_digest,snapshot_json,created_at,finished_at)
    VALUES ('owner','draft',?,?,'dsh','digest','{}',?,?)`).run(id,state,f.at,finishedAt);
  review('review-finished-unknown','unknown',f.at);
  assert.equal(f.registry.pendingProject('project').some(item=>item.kind==='review'),false);
  review('review-running','running',null);
  assert.deepEqual(f.registry.pendingProject('project').filter(item=>item.kind==='review').map(item=>item.id),['review-running']);
  const move={projectId:'project',expectedVersion:workspace.version,operationId:'move-after-unknown-review',destination:join(f.directory,'moved'),mode:'copy'};
  denied(f.registry.migrateProject(move),'workspace_has_pending_execution');
  f.storage.db.prepare("UPDATE content_reviews SET state='unknown',finished_at=? WHERE review_id='review-running'").run(f.at);
  ready(f.registry.migrateProject(move));
});

test('saving a draft keeps the article and skips tool state such as a deep browser profile',async t=>{
  const f=await fixture(t);await f.project('newsletter','content');
  const draft=join(f.directory,'draft');await mkdir(join(draft,'shots'),{recursive:true});
  await writeFile(join(draft,'final.md'),'# Article\n');await writeFile(join(draft,'shots','one.png'),'png');
  const deep=join(draft,'.chrome-tmp4',...Array.from({length:12},(_,index)=>'level'+index));
  await mkdir(deep,{recursive:true});await writeFile(join(deep,'state'),'browser');
  const files=await preserveDraftFiles(f.registry,{operationId:'draft-op',projectId:'newsletter',employeeId:f.person('editor'),taskRef:'draft:one'},draft,'drafts/one');
  assert.deepEqual(files.map(file=>file.name),['final.md','shots/one.png']);
});

async function databaseBeforeManifestDrop(path) {
  const index=(await historicalMigrations()).findIndex(sql=>sql.includes('DROP TABLE IF EXISTS workspace_artifact_manifests'));
  assert.ok(index>0,'the manifest drop is a historical migration');
  const db=await historicalDatabase(path,index);
  db.prepare(`INSERT INTO workspace_locations (id,owner_id,kind,node_id,path,purpose,managed,version,created_at,updated_at)
    VALUES ('w','owner','execution','local','/historical/workspace','fixture',0,1,0,0)`).run();
  return db;
}

test('upgrading drops the stored artifact manifest copies and gives their space back', async t=>{
  const directory=await mkdtemp(join(tmpdir(),'perpetua-manifest-drop-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const path=join(directory,'employee.sqlite');
  const last=await currentSchemaVersion();
  const preview=await databaseBeforeManifestDrop(path);
  const insert=preview.prepare('INSERT INTO workspace_artifact_manifests VALUES (?,?,?,?,?,?)');
  const body=JSON.stringify({files:'x'.repeat(200_000)});
  for (let revision=1;revision<=200;revision++) insert.run('owner','w',revision,'d',body,revision);
  preview.close();
  const before=(await stat(path)).size;
  const storage=await Storage.open(path);
  t.after(()=>storage.close());
  assert.equal(storage.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='workspace_artifact_manifests'").get(),undefined);
  assert.equal(Number(storage.db.prepare('SELECT max(version) AS v FROM schema_migrations').get().v),last);
  assert.ok((await stat(path)).size<before/4,'the freed pages are returned to the disk');
});

test('identical saved evidence is stored once, and older repeats are folded into the first copy', async t=>{
  const f=await fixture(t);await f.project('project');
  const save=(operationId,relativePath,content,storage='registry')=>f.registry.saveArtifact({operationId,projectId:'project',storage,relativePath,content});
  const first=save('review-1','draft/reviews/1/frozen.json','same material');
  const second=save('review-2','draft/reviews/2/frozen.json','same material');
  const other=save('review-3','draft/reviews/3/frozen.json','other material');
  assert.equal(second.path,first.path,'a repeat reads the first copy');
  assert.equal(second.relativePath,'draft/reviews/2/frozen.json','and keeps its own place in the record');
  assert.equal(existsSync(join(dirname(dirname(first.path)),'2','frozen.json')),false,'no second file is written');
  assert.notEqual(other.path,first.path);
  assert.equal(f.registry.readArtifact(second.id).content,'same material');
  assert.equal(f.registry.artifact(second.id).available,true);
  assert.throws(()=>save('review-4','draft/reviews/2/frozen.json','changed'),/artifact_path_conflict/,'its place cannot be reused for other content');
  const code=save('code-1','notes/a.txt','same material','project');
  assert.notEqual(code.path,first.path,'files in the project checkout are always their own');

  // A row pointing at a file that is not a copy of its content is refused.
  f.storage.db.prepare('UPDATE workspace_artifacts SET path=? WHERE id=?').run(other.path,second.id);
  assert.equal(f.registry.artifact(second.id).available,false);
  f.storage.db.prepare('UPDATE workspace_artifacts SET path=? WHERE id=?').run(first.path,second.id);

  // Repeats saved before sharing: separate files with the same content.
  const later=save('review-5','draft/reviews/5/notes.md','old notes');
  const repeat=join(dirname(dirname(later.path)),'6','notes.md'),changed=join(dirname(dirname(later.path)),'7','notes.md');
  await mkdir(dirname(repeat),{recursive:true});await writeFile(repeat,'old notes');
  await mkdir(dirname(changed),{recursive:true});await writeFile(changed,'edited by hand');
  for (const [id,path,relative] of [['old-6',repeat,'draft/reviews/6/notes.md'],['old-7',changed,'draft/reviews/7/notes.md']])
    f.storage.db.prepare(`INSERT INTO workspace_artifacts
      (id,owner_id,operation_id,payload_digest,workspace_id,project_id,relative_path,path,node_id,digest,size,media_type,created_at)
      SELECT ?,owner_id,?,payload_digest,workspace_id,project_id,?,?,node_id,digest,size,media_type,created_at+1 FROM workspace_artifacts WHERE id=?`)
      .run(id,id,relative,path,later.id);
  assert.deepEqual(f.registry.shareDuplicateEvidence(),{shared:1,bytes:9});
  assert.equal(existsSync(repeat),false);
  assert.equal(f.registry.readArtifact('old-6').content,'old notes');
  assert.equal(await readFile(changed,'utf8'),'edited by hand','a file that no longer matches is left alone');
  assert.deepEqual(f.registry.shareDuplicateEvidence(),{shared:0,bytes:0},'running it again changes nothing');
});

test('a week after a draft closes its call process files go, and the conclusion stays', async t=>{
  const {pruneClosedDraftEvidence,draftEvidenceKeptMs}=await import('../dist/core/ticket-board.js');
  const f=await fixture(t);await f.project('project');
  const save=(name,content,draft='draft-1')=>f.registry.saveArtifact({operationId:draft+':'+name,projectId:'project',storage:'registry',
    relativePath:'draft-history/'+draft+'/reviews/r1/sessions/s1/'+name,content});
  const prompt=save('prompt.txt','long prompt'),input=save('input.json','{"material":1}'),sources=save('sources.json','shared sources');
  const raw=save('native-output.txt','结论：可以发'),output=save('output.txt','结论：可以发'),receipt=save('native-receipt.json','{}');
  assert.equal(output.path,raw.path,'the conclusion shares the identical raw output');
  const frozen=f.registry.saveArtifact({operationId:'draft-1:frozen',projectId:'project',storage:'registry',
    relativePath:'draft-history/draft-1/reviews/r1/frozen-package.json',content:'frozen'});
  const open=save('sources.json','shared sources','draft-2');
  assert.equal(open.path,sources.path,'the open draft reads the same copy');

  const now=Date.now();
  const card=(recordId,status,age)=>({recordKind:'draft',projectId:'project',recordId,status,updatedAt:now-age});
  assert.equal(pruneClosedDraftEvidence([card('draft-1','done',draftEvidenceKeptMs-60_000),card('draft-2','in_review',draftEvidenceKeptMs*2)],f.registry,now),0,
    'less than a week, or still open: nothing goes');
  assert.equal(pruneClosedDraftEvidence([card('draft-1','cancelled',draftEvidenceKeptMs)],f.registry,now),2,
    'prompt and input go; sources and the raw output are still read by kept artifacts');
  assert.equal(f.registry.artifact(raw.id).unavailableReason,'artifact_pruned');
  assert.equal(f.registry.readArtifact(output.id).content,'结论：可以发','the conclusion is judged by its own name and stays');
  const listed=f.registry.manifest(f.registry.artifact(output.id).workspaceId).body.files.map(file=>file.id);
  assert.ok(listed.includes(output.id) && !listed.includes(prompt.id) && !listed.includes(raw.id),'pruned artifacts leave the list');
  assert.deepEqual(f.registry.shareDuplicateEvidence(),{shared:0,bytes:0},'pruned rows are not folded again');
  for (const gone of [prompt,input]) {
    assert.equal(existsSync(gone.path),false);
    assert.equal(f.registry.artifact(gone.id).unavailableReason,'artifact_pruned');
  }
  assert.equal(existsSync(sources.path),true,'a copy the open draft still reads stays');
  assert.equal(f.registry.readArtifact(open.id).content,'shared sources');
  assert.equal(f.registry.artifact(sources.id).unavailableReason,'artifact_pruned');
  for (const kept of [output,receipt,frozen]) assert.equal(f.registry.artifact(kept.id).available,true);
  assert.equal(pruneClosedDraftEvidence([card('draft-1','cancelled',draftEvidenceKeptMs)],f.registry,now),0,'once only');
});

test('a draft published long after its last job update counts as closed from its publication', async t=>{
  const {ticketBoard}=await import('../dist/core/ticket-board.js');
  const f=await fixture(t);await f.project('project');
  const now=Date.now(),day=86_400_000;
  f.storage.db.prepare(`INSERT INTO tickets(owner_id,key,project_id,seq,department,title,record_kind,record_id,created_at)
    VALUES ('owner','WW-00001','project',1,'operations','稿子','draft','draft-1',?)`).run(now-12*day);
  f.storage.db.exec('PRAGMA foreign_keys=OFF');
  f.storage.db.prepare(`INSERT INTO article_links VALUES ('owner','project','draft-1','d','account','article',?,'c')`).run(now-2*day);
  f.storage.db.exec('PRAGMA foreign_keys=ON');
  const [card]=ticketBoard(f.storage.db,'owner',{drafts:[{directiveId:'draft-1',status:'done',statusLabel:'Done'}]},now,true);
  assert.equal(card.updatedAt,now-2*day);
});

test('a database still opens when the space cannot be given back yet', async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const directory=await mkdtemp(join(tmpdir(),'perpetua-vacuum-busy-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const path=join(directory,'employee.sqlite');
  const preview=await databaseBeforeManifestDrop(path);
  const insert=preview.prepare('INSERT INTO workspace_artifact_manifests VALUES (?,?,?,?,?,?)');
  const body=JSON.stringify({files:'x'.repeat(200_000)});
  for (let i=0;i<200;i++) insert.run('owner','w',i,'d',body,i);
  preview.close();
  let storage;
  // VACUUM fails when another writer takes the lock right after the migrations, or the disk lacks room for its copy.
  const exec=DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec=function(sql){ if (/VACUUM/.test(sql)) throw new Error('database is locked'); return exec.call(this,sql); };
  try { storage=await Storage.open(path); } finally { DatabaseSync.prototype.exec=exec; }
  t.after(()=>storage.close());
  assert.equal(storage.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='workspace_artifact_manifests'").get(),undefined);
});

test('the native launch and domain authorization share a transaction; a rejected domain cannot leave a launch',async t=>{
  const f=await fixture(t), cwd=await f.project('launch-fence');
  const input=f.input('launch-fence',cwd,{operationId:'transactional-attempt'});
  const created=ready(f.registry.beginSession(input)), ref=created.session.id, db=f.storage.db;
  let calls=0;
  assert.throws(()=>f.registry.markLaunching(ref,{operationId:input.operationId},()=>{
    assert.equal(db.isTransaction,true);
    assert.equal(db.prepare('SELECT state FROM execution_attempts WHERE operation_id=?').get(input.operationId).state,'launch_committed');
    throw Error('domain authority changed');
  }),/domain authority changed/);
  assert.equal(f.registry.session(ref).uses[0].state,'prepared');
  assert.equal(db.prepare('SELECT 1 FROM execution_attempts WHERE operation_id=?').get(input.operationId),undefined);
  ready(f.registry.markLaunching(ref,{operationId:input.operationId},()=>{ assert.equal(db.isTransaction,true); }));
  calls++; // Only a returned committed intent may cross into the external runner.
  assert.equal(f.registry.markLaunching(ref,{operationId:input.operationId}).status,'waiting');
  assert.equal(calls,1);
  recorded(f.registry.recordNative(ref,{operationId:input.operationId,nativeSessionId:'verified-thread',cwd,backend:'codex',capabilities}));
  assert.equal(db.prepare('SELECT state FROM execution_attempts WHERE operation_id=?').get(input.operationId).state,'launch_committed');
  assert.equal(f.registry.recordNativeActivity(ref,input.operationId,123),true);
  assert.equal(db.prepare('SELECT state FROM execution_attempts WHERE operation_id=?').get(input.operationId).state,'running');
});

test('shared backend contention is pre-launch waiting, costs no new call, and can proceed once the exact old operation settles',async t=>{
  const f=await fixture(t), db=f.storage.db;
  const {beginExecution,recordExecution}=await import('../dist/core/execution-protocol.js');
  const {departmentCall,DepartmentUnavailable}=await import('../dist/core/resource-budget.js');
  const cwd=await f.project('blocked-worker');
  for (const n of [1,2]){
    assert.equal(beginExecution(db,{ownerId:'owner',domain:'lab',taskId:'holder-'+n,operationId:'hold-op-'+n,inputVersion:'1',
      lane:'legacy',now:f.at,resources:[],provider:{key:'codex',limit:2}}).status,'committed');
    recordExecution(db,'owner','hold-op-'+n,{kind:'unknown',evidenceRef:'lost-exact-'+n,now:f.at});
  }
  let calls=0;
  const send=()=>preservedAgentCall({registry:f.registry,
    session:f.input('blocked-worker',cwd,{operationId:'work-next'}),
    relativePath:'wait-check',prompt:'fake bounded controls only',input:{body:'fixture'},
    admit:(invoke,commit,prepare)=>departmentCall(db,'owner','blocked-worker','engineering','codex',undefined,invoke,
      ()=>f.at,undefined,commit,prepare),
    invoke:async()=>{calls++;return 'completed';}});
  // Unknown holders keep their provider capacity but do not consume independent scheduling slots.
  await assert.rejects(send(),error=>error instanceof DepartmentUnavailable && error.reason==='execution_provider_capacity_unconfirmed');
  assert.equal(calls,0);assert.equal(db.prepare('SELECT count(*) AS n FROM department_calls').get().n,0);
  assert.equal(f.registry.sessionForOperation('work-next')?.uses[0].state,'prepared');
  recordExecution(db,'owner','hold-op-1',{kind:'stopped',evidenceRef:'exact-exit-1',now:f.at});
  assert.equal(await send(),'completed');assert.equal(calls,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM department_calls').get().n,1);
});

test('a pre-protocol unknown native worker is still charged against the proper provider',async t=>{
  const f=await fixture(t),db=f.storage.db,cwd=await f.project('previous-native');
  const {beginExecution}=await import('../dist/core/execution-protocol.js');
  const input=f.input('previous-native',cwd,{operationId:'pre-upgrade-native'});
  const session=ready(f.registry.beginSession(input)).session;
  ready(f.registry.markLaunching(session.id,{operationId:input.operationId}));
  // Exercise the migration shape where there is only the historical session-uses ledger.
  assert.equal(db.prepare('DELETE FROM execution_attempts WHERE operation_id=?').run(input.operationId).changes,1);
  assert.equal(f.registry.recoverLaunching().recovered,1);
  const args={ownerId:'owner',domain:'lab',taskId:'independent',operationId:'test-legacy-provider',
    lane:'legacy',inputVersion:'1',resources:[],now:f.at,parallelLimit:2};
  assert.equal(beginExecution(db,{...args,provider:{key:'codex',limit:1}}).reason,'execution_provider_capacity_unconfirmed');
  assert.equal(beginExecution(db,{...args,provider:{key:'claude',limit:1}}).status,'committed');
});

test('native workspace identity, DSH checkpoint, and actual prompt activity are separate durable facts',async t=>{
  const f=await fixture(t),root=await f.project('project');
  const input=f.input('project',root,{operationId:'status-only-dsh-op',backend:'dsh'});
  const session=ready(f.registry.beginSession(input)).session;
  const attempt=()=>f.storage.db.prepare("SELECT state FROM execution_attempts WHERE owner_id='owner' AND operation_id=?").get(input.operationId).state;
  const proof=()=>f.storage.db.prepare("SELECT count(*) AS count FROM execution_evidence WHERE owner_id='owner' AND operation_id=? AND kind='running'").get(input.operationId).count;
  ready(f.registry.markLaunching(session.id,{operationId:input.operationId}));
  recorded(f.registry.recordNative(session.id,{operationId:input.operationId,nativeSessionId:'dsh-fixture-id',cwd:root,capabilities}));
  assert.equal(attempt(),'launch_committed');
  assert.equal(f.registry.recordNativeActivity(session.id,input.operationId),false,'native ID alone cannot confirm DSH activity');
  f.registry.recordDshCheckpoint(session.id,input.operationId,{afterSeq:17,promptDigest:hash('original')});
  assert.equal(attempt(),'launch_committed');
  assert.equal(proof(),0);
  assert.equal(f.registry.recordNativeActivity(session.id,input.operationId),true);
  assert.equal(f.registry.recordNativeActivity(session.id,input.operationId),true);
  assert.equal(attempt(),'running');
  assert.equal(proof(),1);
  await f.reopen();
  f.registry.recoverLaunching();
  assert.equal(attempt(),'unknown');
  assert.equal(proof(),1,'history retains the activity without claiming the worker is still running');
  assert.equal(f.registry.recordNativeActivity(session.id,input.operationId),false,'late callback cannot resurrect an unknown attempt');
  assert.equal(f.registry.beginSession(input).status,'waiting');
});

test('DSH writers at project root lock only the registered destination of their own draft',async t=>{
  const f=await fixture(t),db=f.storage.db,projectId='content';
  await f.project(projectId,'content');
  const root=f.registry.projectDirectory(projectId).path;
  const writer=async id=>{
    const draftWritePath=join(root,'drafts',id);
    await mkdir(draftWritePath,{recursive:true});
    f.registry.registerExecutionDirectory({projectId,path:draftWritePath,purpose:'draft'});
    db.prepare("INSERT INTO operations_drafts VALUES ('owner',?,?,'report','option','failed',?,1,NULL,'pending')")
      .run(projectId,id,draftWritePath);
    return f.input(projectId,root,{employeeId:f.person('editor'),backend:'dsh',taskRef:'draft:'+id,
      operationId:'operations-writer:'+id+':0:abc',draftWritePath});
  };
  const first=await writer('one'),second=await writer('two');
  for(const change of [{draftWritePath:second.draftWritePath},{draftWritePath:root},{backend:'codex'},
    {operationId:'operations-review:one'},{cwd:first.draftWritePath}])
    denied(f.registry.beginSession({...first,...change}),'invalid_draft_write_path');
  for(const input of [first,second]) {
    const {session}=ready(f.registry.beginSession(input));
    assert.equal(session.cwd,root);
    assert.equal(f.registry.draftWritePathForOperation(input.operationId),input.draftWritePath);
    ready(f.registry.markLaunching(session.id,{operationId:input.operationId}));
    const {resources}=db.prepare('SELECT resources FROM execution_attempts WHERE operation_id=?').get(input.operationId);
    assert.equal(JSON.parse(resources).find(resource=>resource.kind==='write_path').key,input.draftWritePath);
  }
  const third=await writer('three');
  const {session}=ready(f.registry.beginSession(third));
  const launch=f.registry.prepareLaunch(session.id,third.operationId);
  db.prepare("UPDATE operations_drafts SET directory=? WHERE directive_id='three'").run(first.draftWritePath);
  denied(launch(),'invalid_draft_write_path');
});

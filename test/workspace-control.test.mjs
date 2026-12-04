import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { EmployeeTeam } from '../dist/core/employee-team.js';
import { Governance } from '../dist/core/governance.js';
import { Storage } from '../dist/core/storage.js';
import { WorkspaceRegistry } from '../dist/core/workspace-registry.js';

async function setup(t) {
  const root=await mkdtemp(join(tmpdir(),'perpetua-workspace-control-'));
  const repo=join(root,'existing-repository'),dataDirectory=join(root,'perpetua-data');
  await mkdir(repo);await writeFile(join(repo,'source.txt'),'Existing project files.\n');
  const storage=await Storage.open(':memory:'),governance=new Governance(storage),owner='owner';
  const team=new EmployeeTeam(storage.db,owner);team.initializeDefaults();
  const create=(ownerId,projectId,workspace)=>{
    const result=governance.command(ownerId,{version:1,commandId:randomUUID(),projectId,type:'CreateProject',payload:{title:projectId,workspace}});
    assert.equal(result.verdict,'allow',result.reason);
  };
  create(owner,'code',repo);create(owner,'content',join(root,'legacy-content'));
  create('other-owner','other-project',join(root,'other-project'));
  assert.equal(governance.command(owner,{version:1,commandId:'activate-code',projectId:'code',type:'ActivateCharter',
    expectedVersion:1,payload:{purpose:'An authorized fixture project.',reportIntervalMs:60_000}}).verdict,'allow');
  const registry=new WorkspaceRegistry(storage.db,owner,{dataDirectory});
  const server=controlServer(governance,{ownerId:owner,token:'workspace-control-fixture',workspaces:registry});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));storage.close();await rm(root,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port+'/v1';
  const request=async(path,payload,authorized=true)=>{
    const response=await fetch(base+path,{method:payload===undefined?'GET':'POST',
      headers:{'Content-Type':'application/json',...(authorized?{Authorization:'Bearer workspace-control-fixture'}:{})},
      ...(payload===undefined?{}:{body:JSON.stringify(payload)})});
    return {status:response.status,body:await response.json()};
  };
  const employee=team.overview().employees.find(person=>person.role==='engineer');
  return {root,repo,dataDirectory,storage,governance,registry,team,employee,request};
}

test('workspace HTTP reads are inert and registration binds the displayed version and Owner',async t=>{
  const {repo,dataDirectory,storage,governance,request}=await setup(t);
  assert.equal((await request('/workspaces',undefined,false)).status,401);
  assert.equal((await request('/projects/code/workspace',{kind:'code',path:repo,expectedVersion:0},false)).status,401);
  const before=await readdir(repo),view=await request('/workspaces');
  assert.equal(view.status,200);assert.deepEqual(view.body.workspaces,[]);assert.deepEqual(view.body.sessions,[]);
  assert.equal(view.body.projects.find(item=>item.projectId==='code').registered,false);
  assert.equal(view.body.projects.some(item=>item.projectId==='other-project'),false);
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM workspace_locations').get().n,0);
  await assert.rejects(stat(dataDirectory),{code:'ENOENT'},'opening records does not create personal or project directories');
  assert.deepEqual(await readdir(repo),before,'existing repositories are scanned, not reinitialized');
  assert.equal((await request('/workspaces?ownerId=other-owner')).status,400);
  assert.equal((await request('/projects/code/workspace',{ownerId:'other-owner',kind:'code',path:repo,expectedVersion:0})).status,400);
  assert.equal((await request('/projects/other-project/workspace',{kind:'content',expectedVersion:0})).status,409);
  const payload={kind:'code',path:repo,expectedVersion:0,operationId:'register:code'};
  const registered=await request('/projects/code/workspace',payload);
  assert.equal(registered.status,200,JSON.stringify(registered.body));assert.equal(registered.body.workspace.version,1);
  assert.equal(registered.body.workspace.canonicalPath,repo);
  assert.equal((await request('/projects/code/workspace',payload)).body.workspace.id,registered.body.workspace.id);
  assert.equal((await request('/projects/code/workspace',{...payload,operationId:'another-registration'})).status,409);
  assert.deepEqual(await readdir(repo),before);
  const managed=await request('/projects/content/workspace',{kind:'content',expectedVersion:0,operationId:'register:content'});
  assert.equal(managed.status,200,JSON.stringify(managed.body));assert.equal(managed.body.workspace.managed,true);
  assert.equal(managed.body.workspace.path,join(dataDirectory,'projects','content'));
  assert.equal(governance.status('owner').find(item=>item.id==='content').workspace,managed.body.workspace.path);
  assert.equal((await request('/workspaces?projectId=code')).body.workspaces.every(item=>item.projectId==='code'),true);
});

function begin(registry,employee,repo,operationId='call:one') {
  const result=registry.beginSession({operationId,employeeId:employee.id,scopeKind:'project',projectId:'code',
    taskRef:'engineering:report-one',executionRef:'report-one:attempt-1',attempt:1,backend:'codex',cwd:repo,
    contextDigest:createHash('sha256').update('frozen authorized fixture').digest('hex'),mode:'new'});
  assert.equal(result.status,'ready',JSON.stringify(result));return result.session;
}

test('session and artifact inspection remain read only and only open registered, unchanged material',async t=>{
  const {repo,root,registry,employee,team,storage,request}=await setup(t);
  const session=begin(registry,employee,repo);
  assert.equal(registry.configureProject({projectId:'content',kind:'content',expectedVersion:0}).status,'ready');
  registry.employeeHome(employee.id);
  registry.employeeHome(team.overview().employees.find(person=>person.role==='qa').id);
  const artifact=registry.saveArtifact({operationId:'material:one',projectId:'code',employeeId:employee.id,
    sessionRef:session.sessionRef,taskRef:session.taskRef,relativePath:'notes/review.txt',content:'Reviewed material.\n',mediaType:'text/plain'});
  const sessionBefore=registry.session(session.sessionRef);
  const readSession=await request('/workspaces/sessions/'+session.sessionRef);
  assert.equal(readSession.status,200);assert.equal(readSession.body.employeeId,employee.id);
  assert.equal(readSession.body.cwd,repo);assert.equal(readSession.body.nativeSessionId,null);
  const scoped=(await request('/workspaces?taskRef='+encodeURIComponent(session.taskRef))).body;
  assert.equal(scoped.sessions[0].sessionRef,session.sessionRef);
  assert.ok(scoped.workspaces.length>0);assert.equal(scoped.workspaces.every(item=>item.projectId==='code'),true,'a work order never displays unrelated project roots');
  assert.equal(scoped.personalSpaces.some(item=>item.employeeId!==employee.id),false,'a work order never displays another employee home');
  assert.equal((await request('/workspaces?sessionRef='+session.sessionRef)).body.artifacts[0].id,artifact.id);
  const text=await request('/workspaces/artifacts/'+artifact.id+'/content');
  assert.equal(text.status,200);assert.equal(text.body.encoding,'utf8');assert.equal(text.body.content,'Reviewed material.\n');
  assert.deepEqual(registry.session(session.sessionRef),sessionBefore,'GET never marks a prepared call as launched or changes its writer');
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM dispatches').get().n,0);
  assert.equal((await request('/workspaces/artifacts/unregistered/content')).status,409);
  const privatePath=join(root,'not-registered.txt');await writeFile(privatePath,'Do not open through an arbitrary path.');
  assert.equal((await request('/workspaces?path='+encodeURIComponent(privatePath))).status,400);
  const foreign=new WorkspaceRegistry(storage.db,'other-owner',{dataDirectory:join(root,'other-data')});
  assert.equal(foreign.session(session.sessionRef),undefined);assert.equal(foreign.artifact(artifact.id),undefined);
  await writeFile(artifact.path,'Replaced outside the registry.\n');
  const changed=await request('/workspaces/artifacts/'+artifact.id+'/content');
  assert.equal(changed.status,409);assert.ok(['artifact_digest_mismatch','artifact_changed'].includes(changed.body.reason || changed.body.error),JSON.stringify(changed.body));
});

test('migration stays blocked until the Owner reconciles the exact execution and retains original materials',async t=>{
  const {repo,root,registry,employee,storage,request}=await setup(t);
  const session=begin(registry,employee,repo),ref=session.sessionRef,operationId='call:one';
  assert.notEqual(registry.markLaunching(ref,{operationId}).status,'denied');
  const artifact=registry.saveArtifact({operationId:'material:before-move',projectId:'code',employeeId:employee.id,sessionRef:ref,
    taskRef:session.taskRef,relativePath:'materials/output.txt',content:'Retain this version.\n'});
  const current=registry.overview({projectId:'code'}).workspaces.find(item=>item.kind==='project');
  const migration={expectedVersion:current.version,operationId:'move:code',destination:join(root,'moved-code'),mode:'copy'};
  assert.equal((await request('/projects/code/workspace/migrate',{...migration,expectedVersion:0})).status,400);
  assert.equal((await request('/projects/code/workspace/migrate',migration)).status,409);
  const live=await request('/workspaces/sessions/'+ref);assert.equal(live.body.state,'busy');
  assert.equal(registry.finishSession(ref,{operationId,outcome:'unknown',reason:'fixture_lost_process_receipt'}).status,'recorded');
  assert.equal((await request('/workspaces/sessions/'+ref)).body.state,'unknown');
  assert.equal((await request('/projects/code/workspace/migrate',migration)).status,409,'unknown work remains blocked after read-only inspection');
  assert.equal((await request('/workspaces/sessions/'+ref+'/reconcile')).status,404,'a GET cannot unlock the writer');
  assert.equal((await request('/workspaces/sessions/'+ref+'/reconcile',{operationId,processStopped:false,evidence:'Unchecked.'})).status,400);
  assert.equal((await request('/workspaces/sessions/'+ref+'/reconcile',{operationId,processStopped:true,evidence:'  '})).status,400);
  assert.equal((await request('/workspaces/sessions/'+ref+'/reconcile',{operationId:'old:call',processStopped:true,evidence:'An older execution was stopped.'})).status,409);
  assert.equal(registry.session(ref).activeOperationId,operationId,'failed confirmations never release the current call');
  const proof={operationId,processStopped:true,evidence:'Checked the executor PID and final log: the process has stopped.'};
  const reconciled=await request('/workspaces/sessions/'+ref+'/reconcile',proof);
  assert.equal(reconciled.status,200,JSON.stringify(reconciled.body));assert.equal(reconciled.body.receipt.outcome,'failed');
  assert.equal((await request('/workspaces/sessions/'+ref+'/reconcile',proof)).status,200,'same confirmation is idempotent');
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM dispatches').get().n,0,'reconciliation neither restarts nor completes a domain execution');
  const moved=await request('/projects/code/workspace/migrate',migration);
  assert.equal(moved.status,200,JSON.stringify(moved.body));assert.equal(moved.body.workspace.version,current.version+1);
  assert.equal(await readFile(artifact.path,'utf8'),'Retain this version.\n','copy keeps the original material');
  const redirected=await request('/workspaces/artifacts/'+artifact.id+'/content');
  assert.equal(redirected.status,200);assert.equal(redirected.body.content,'Retain this version.\n');
  assert.equal(redirected.body.artifact.path,join(migration.destination,'materials/output.txt'));
  assert.equal((await request('/workspaces/sessions/'+ref)).body.cwd,repo,'history keeps the actual original cwd');
  const stale=await request('/projects/code/workspace/migrate',{...migration,operationId:'move:stale',destination:join(root,'third-code')});
  assert.equal(stale.status,409);assert.equal(stale.body.reason,'workspace_version_conflict');
});

test('the folder chooser returns the Owner choice, a cancel, or says it is unavailable',async t=>{
  const governance=new Governance(await Storage.open(':memory:'));
  const answers=['/Users/owner/content',null];const prompts=[];
  const serve=async config=>{
    const server=controlServer(governance,{ownerId:'owner',token:'picker-fixture',...config});
    server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
    return async(body,authorized=true)=>{
      const response=await fetch('http://127.0.0.1:'+server.address().port+'/v1/folder-picker',{method:'POST',
        headers:{'Content-Type':'application/json',...(authorized?{Authorization:'Bearer picker-fixture'}:{})},body:JSON.stringify(body)});
      return {status:response.status,body:await response.json()};
    };
  };
  const pick=await serve({pickFolder:async prompt=>{prompts.push(prompt);return answers.shift();}});
  assert.equal((await pick({prompt:'选择文件夹'},false)).status,401);
  assert.deepEqual(await pick({prompt:'选择文件夹'}),{status:200,body:{path:'/Users/owner/content'}});
  assert.deepEqual(await pick({prompt:'选择文件夹'}),{status:200,body:{cancelled:true}});
  assert.deepEqual(prompts,['选择文件夹','选择文件夹'],'an unauthenticated request never opens a dialog');
  const failing=await serve({pickFolder:async()=>{throw new Error('osascript');}});
  assert.equal((await failing({prompt:'x'})).status,503);
  const none=await serve({});
  assert.deepEqual(await none({prompt:'x'}),{status:404,body:{error:'folder_picker_unavailable'}});
});

test('the research folder is refused in plain words, not a server error, while no secretary is in post', async t => {
  const { root, storage, governance, request } = await setup(t);
  storage.db.prepare("UPDATE employees SET status='suspended' WHERE id IN (SELECT employee_id FROM employee_roles WHERE role='secretary')").run();
  const refused = await request('/lab/folder', { path: join(root, 'research') });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.reason, 'active_secretary_required_for_charter');
  assert.equal(governance.status('owner').find(project => project.id === 'lab')?.state, 'draft', 'nothing is authorized without a secretary');
});

test('the research folder creates the 实验室 project only when the folder is usable', async t => {
  const { root, repo, dataDirectory, governance, registry, request } = await setup(t);
  const refused = await request('/lab/folder', { path: root });
  assert.equal(refused.status, 409); assert.equal(refused.body.reason, 'unsafe_workspace_root');
  const taken = await request('/lab/folder', { path: repo });
  assert.equal(taken.status, 409); assert.equal(taken.body.reason, 'workspace_ownership_conflict');
  assert.ok(!governance.status('owner').some(project => project.id === 'lab'), 'a refused folder leaves no project behind');
  const folder = join(root, 'research');
  const saved = await request('/lab/folder', { path: folder });
  assert.equal(saved.status, 200, JSON.stringify(saved.body)); assert.equal(saved.body.projectId, 'lab');
  assert.equal(registry.projectFolder('lab').purpose, 'lab');
  const lab = () => governance.status('owner').find(project => project.id === 'lab');
  assert.equal(lab().state, 'active', 'choosing the folder authorizes the lab project');
  assert.equal(lab().departmentStatus?.department, 'lab');
  assert.ok(lab().responsibility);
  const version = lab().version;
  assert.equal((await request('/lab/folder', { path: folder })).status, 200, 'choosing the same folder again is harmless');
  assert.equal(lab().version, version, 'choosing it again changes nothing');
  const moved = await request('/lab/folder', { path: join(root, 'elsewhere') });
  assert.equal(moved.status, 409); assert.equal(moved.body.reason, 'workspace_migration_required');
});

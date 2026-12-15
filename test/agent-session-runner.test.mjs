import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { agentSessionArguments, processExited, runAgentSession } from '../dist/core/agent-session-runner.js';
import { EmployeeTeam } from '../dist/core/employee-team.js';
import { Storage } from '../dist/core/storage.js';
import { WorkspaceRegistry } from '../dist/core/workspace-registry.js';

test('engineering CLI sessions never pass a native worktree flag: Perpetua allocates the ticket worktree', () => {
  for (const backend of ['codex','claude']) assert(!agentSessionArguments(backend,'engineering',null).includes('--worktree'));
});

async function fixture(t,name) {
  const root=await mkdtemp(join(tmpdir(),'perpetua-agent-session-'+name+'-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const cwd=join(root,'project');await mkdir(cwd);
  return {root,cwd};
}

async function fakeCli(root,body) {
  const bin=join(root,'fixture-cli.mjs');
  await writeFile(bin,'#!/usr/bin/env node\n'+
    "import {writeFileSync} from 'node:fs';\n"+
    "import {join} from 'node:path';\n"+
    "let prompt='';for await(const chunk of process.stdin)prompt+=chunk;\n"+
    "writeFileSync(join(process.cwd(),'invocation.json'),JSON.stringify({cwd:process.cwd(),args:process.argv.slice(2),prompt}));\n"+
    body+'\n',{mode:0o700});
  return bin;
}

test('Codex streams and durably reports the real thread ID before an interrupted CLI finishes',async t=>{
  const {root,cwd}=await fixture(t,'early-id');
  const bin=await fakeCli(root,"process.stdout.write('{\"type\":\"thread.started\",');\n"+
    "setTimeout(()=>process.stdout.write('\"thread_id\":\"native-before-abort\"}\\n'),10);\n"+
    'setInterval(()=>{},1000);');
  const controller=new AbortController(),receipts=[],started=[],nativeFile=join(root,'native-receipt.json');
  let usage;
  await assert.rejects(runAgentSession({agent:{kind:'codex',bin},mode:'engineering',cwd,prompt:'A bounded fixture task.',
    signal:controller.signal,timeoutMs:10_000,record:stdout=>{usage=stdout;},turn:{
      onStarted:pid=>started.push(pid),onNative:receipt=>{
        receipts.push(receipt);writeFileSync(nativeFile,JSON.stringify(receipt));controller.abort();
      },
    }}),error=>error.name==='AbortError');
  assert.equal(started.length,1);assert.ok(started[0]>0);
  assert.equal(receipts[0].nativeSessionId,'native-before-abort');
  assert.equal(JSON.parse(await readFile(nativeFile,'utf8')).nativeSessionId,'native-before-abort');
  assert.equal(receipts[0].cwd,cwd);assert.equal(receipts[0].backend,'codex');
  assert.match(usage,/native-before-abort/,'failure still reports the available usage/output evidence');
  const invoked=JSON.parse(await readFile(join(cwd,'invocation.json'),'utf8'));
  assert.equal(invoked.prompt,'A bounded fixture task.');assert.ok(invoked.args.includes('--json'));
  assert.equal(invoked.args.includes('--ephemeral'),false);
});

test('persistent CLI turns use the actual canonical cwd, resume ID and role-specific tool restrictions',async t=>{
  for(const kind of ['codex','claude']) await t.test(kind,async t=>{
    const {root,cwd}=await fixture(t,kind),alias=join(root,'project-alias');await symlink(cwd,alias,'dir');
    const sessionId='native-'+kind+'-existing';
    const output=kind==='codex'
      ? JSON.stringify({type:'thread.started',thread_id:sessionId})+'\n'+JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Saved reply.'}})+'\n'
      : JSON.stringify({session_id:sessionId,is_error:false,result:'Saved reply.'});
    const bin=await fakeCli(root,'process.stdout.write('+JSON.stringify(output)+');');
    const native=[];
    const result=await runAgentSession({agent:{kind,bin},mode:'writer',cwd:root,prompt:'First line.\nSecond line with `literal` syntax.',
      timeoutMs:10_000,turn:{cwd:alias,sessionId,onNative:receipt=>native.push(receipt)}});
    assert.equal(result.text,'Saved reply.');assert.equal(result.sessionId,sessionId);assert.equal(result.receipt.cwd,cwd);
    assert.equal(result.receipt.capabilities.persistent,true);assert.equal(result.receipt.capabilities.resumable,true);
    assert.equal(result.receipt.capabilities.historyReadable,false,'retaining a native ID does not fabricate history-reading support');
    assert.equal(result.receipt.capabilities.openable,false);
    assert.ok(native.every(receipt=>receipt.nativeSessionId===sessionId));
    const invoked=JSON.parse(await readFile(join(cwd,'invocation.json'),'utf8'));
    assert.equal(invoked.cwd,cwd);assert.equal(invoked.prompt,'First line.\nSecond line with `literal` syntax.');
    assert.equal(invoked.args.includes('--ephemeral'),false);assert.equal(invoked.args.includes('--no-session-persistence'),false);
    if(kind==='codex') {
      const resume=invoked.args.indexOf('resume');assert.ok(resume>=0);assert.equal(invoked.args[resume+1],sessionId);
      assert.ok(invoked.args.includes('sandbox_mode="workspace-write"'));assert.ok(invoked.args.includes('--json'));
    } else {
      assert.equal(invoked.args[invoked.args.indexOf('--resume')+1],sessionId);
      assert.equal(invoked.args[invoked.args.indexOf('--output-format')+1],'json');
      assert.equal(invoked.args[invoked.args.indexOf('--permission-mode')+1],'dontAsk');
    }
  });
});

test('Claude preserves its reported native ID even when the process exits with an error',async t=>{
  const {root,cwd}=await fixture(t,'claude-error');
  const bin=await fakeCli(root,'process.stdout.write('+JSON.stringify(JSON.stringify({session_id:'claude-failed-native',is_error:true,result:'No final output.'}))+');process.exitCode=7;');
  let receipt;
  await assert.rejects(runAgentSession({agent:{kind:'claude',bin},mode:'research',cwd,prompt:'Read one supplied source.',
    timeoutMs:10_000,turn:{onNative:value=>{receipt=value;writeFileSync(join(root,'failed-receipt.json'),JSON.stringify(value));}}}),error=>error.code===7);
  assert.equal(receipt.nativeSessionId,'claude-failed-native');
  assert.equal(JSON.parse(await readFile(join(root,'failed-receipt.json'),'utf8')).nativeSessionId,'claude-failed-native');
});

test('a Codex failure frame does not turn an earlier assistant fragment into a successful delivery',async t=>{
  const {root,cwd}=await fixture(t,'codex-failed-turn');
  const output=[{type:'thread.started',thread_id:'codex-incomplete-thread'},
    {type:'item.completed',item:{type:'agent_message',text:'An intermediate fragment, not a completed delivery.'}},
    {type:'turn.failed',error:{message:'The provider stopped before completion.'}}].map(frame=>JSON.stringify(frame)).join('\n')+'\n';
  const bin=await fakeCli(root,'process.stdout.write('+JSON.stringify(output)+');'),receipts=[];
  const result=await runAgentSession({agent:{kind:'codex',bin},mode:'engineering',cwd,prompt:'A fixture task with no complete result.',
    timeoutMs:10_000,turn:{onNative:receipt=>receipts.push(receipt)}});
  assert.equal(result,undefined,'an assistant fragment preceding turn.failed is not a success receipt');
  assert.equal(receipts.length,1,'the early and final parse of the same native receipt is notified once');
  assert.equal(receipts[0].nativeSessionId,'codex-incomplete-thread');
});

test('independent review rejects resume before invoking either a CLI or the Desktop backend',async t=>{
  const {root,cwd}=await fixture(t,'review');
  const bin=await fakeCli(root,"process.stdout.write('unexpected invocation');");
  let desktopConnections=0;
  for(const kind of ['codex','claude','dsh']) await assert.rejects(runAgentSession({agent:{kind,bin},mode:'review',cwd,prompt:'Review only.',
    turn:{sessionId:'an-author-session'},connectDesktop:async()=>{desktopConnections++;return undefined;}}),/Independent review/);
  assert.equal(desktopConnections,0);await assert.rejects(stat(join(cwd,'invocation.json')),{code:'ENOENT'});
  assert.throws(() => agentSessionArguments('codex','review',null),/不能保证/);
  // The reviewer loads its skills and looks things up freely; it is not limited to one turn.
  const claude=agentSessionArguments('claude','review',null);
  assert.equal(claude[claude.indexOf('--allowedTools')+1],'Skill,Read,Glob,Grep,WebSearch,WebFetch,Bash');
  assert.notEqual(claude[claude.indexOf('--max-turns')+1],'1');
  for(const flag of ['--restricted','--bare','--disallowed-tools']) assert.ok(!claude.includes(flag), flag);
  assert.ok(claude.includes('--no-session-persistence'));
});

test('independent DSH review uses a fresh ordinary CLI session and no fallback model',async t=>{
  const {root,cwd}=await fixture(t,'ordinary-review-dsh');
  const dshHome=join(root,'dsh');const desktop=join(dshHome,'profiles','desktop');
  await mkdir(desktop,{recursive:true});
  const old=process.env.DSH_HOME;
  process.env.DSH_HOME=dshHome;
  t.after(()=>{if(old===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=old;});
  const frame=JSON.stringify({type:'final',sessionId:'fixture-review-session',reason:{kind:'completed'},text:'Independent review'});
  const captured=join(root,'review-invocation.json');
  const bin=await fakeCli(root,"writeFileSync("+JSON.stringify(captured)+",JSON.stringify({cwd:process.cwd(),args:process.argv.slice(2),prompt}));"
    +'process.stdout.write('+JSON.stringify(frame+'\n')+');');
  const input={agent:{kind:'dsh',bin},mode:'review-dsh',cwd,prompt:'Check the supplied Markdown.',
    connectDesktop:async()=>{throw Error('must not use an author Desktop session');}};
  await assert.rejects(runAgentSession(input),/没有调用别的模型/);
  await assert.rejects(stat(captured),{code:'ENOENT'});
  await writeFile(join(desktop,'cordis.patch.yml'),'- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: fixture\n');
  await assert.rejects(runAgentSession({...input,turn:{sessionId:'author'}}),/fresh session/);
  await assert.rejects(runAgentSession({...input,turn:{dshReplyProfileDigest:'a'.repeat(64)}}),/没有调用别的模型/);
  const output=await runAgentSession(input);
  assert.equal(output.text,'Independent review');
  const call=JSON.parse(await readFile(captured,'utf8'));
  assert.notEqual(call.cwd,cwd,'the reviewer does not start inside the project folder');
  assert.equal(output.receipt.cwd,cwd,'the recorded session keeps its project folder');
  assert.equal(call.args[call.args.indexOf('--permission-mode')+1],'read-only');
  assert.ok(!call.args.includes('--session-id'));
  assert.equal(call.prompt,input.prompt);
});

test('DSH review times out even when its CLI ignores SIGTERM, retaining the native session',async t=>{
  const {root,cwd}=await fixture(t,'review-deadline');
  const desktop=join(root,'dsh','profiles','desktop');
  await mkdir(desktop,{recursive:true});
  const old=process.env.DSH_HOME;
  process.env.DSH_HOME=join(root,'dsh');
  t.after(()=>{if(old===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=old;});
  await writeFile(join(desktop,'cordis.patch.yml'),'- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: fixture\n');
  const bin=await fakeCli(root,[
    "process.on('SIGTERM',()=>{});",
    'process.stdout.write('+JSON.stringify(JSON.stringify({type:'session_started',sessionId:'review-stalled-native'})+'\n')+');',
    'setTimeout(()=>process.exit(13),4_500);',
  ].join('\n'));
  const native=[];
  await assert.rejects(runAgentSession({agent:{kind:'dsh',bin},mode:'review-dsh',cwd,prompt:'Read only.',
    timeoutMs:750,turn:{onNative:value=>native.push(value)}}),error=>
      error.message==='DSH review timed out without a final result' && !processExited(error));
  assert.equal(native.length,1);
  assert.equal(native[0].nativeSessionId,'review-stalled-native');
});

async function desktopFixture(t) {
  const {root}=await fixture(t,'desktop'),storage=await Storage.open(':memory:');t.after(()=>storage.close());
  const team=new EmployeeTeam(storage.db,'owner');team.initializeDefaults();
  const employee=team.resolveRecipient({role:'secretary'});assert.equal(employee.status,'resolved');
  const registry=new WorkspaceRegistry(storage.db,'owner',{dataDirectory:join(root,'data')});
  const cwd=registry.employeeHome(employee.employeeId).path,operationId='desktop:turn';
  const prepared=registry.beginSession({operationId,employeeId:employee.employeeId,scopeKind:'owner',taskRef:'secretary:'+employee.employeeId,
    backend:'dsh',cwd,contextDigest:'c'.repeat(64),mode:'new'});
  assert.equal(prepared.status,'ready',JSON.stringify(prepared));
  assert.equal(registry.markLaunching(prepared.session.sessionRef,{operationId}).status,'ready');
  const bin=await fakeCli(root,"process.stdout.write('unexpected headless fallback');");
  const oldDshHome=process.env.DSH_HOME;process.env.DSH_HOME=join(root,'isolated-dsh-home');
  t.after(()=>{if(oldDshHome===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=oldDshHome;});
  return {root,cwd,registry,bin,operationId,sessionRef:prepared.session.sessionRef};
}

test('Desktop creation commits native identity before prompt submission and retains that identity when submission is uncertain',async t=>{
  for(const outcome of ['completed','no_receipt','no_reply','rpc_lost']) await t.test(outcome,async t=>{
    const {cwd,registry,bin,operationId,sessionRef}=await desktopFixture(t),order=[];
    const desktop={
      workspaceFor:async path=>{order.push('workspace');assert.equal(path,cwd);return 'desktop-workspace';},
      create:async target=>{order.push('create');assert.deepEqual(target,{workspaceId:'desktop-workspace'});return 'desktop-native';},
      prompt:async(sessionId,text)=>{
        order.push('prompt');assert.equal(sessionId,'desktop-native');assert.equal(text,'Owner request.');
        const persisted=registry.session(sessionRef);
        assert.equal(persisted.nativeSessionId,'desktop-native','the receipt must already be durable when a prompt can start');
        assert.equal(persisted.nativeWorkspaceId,'desktop-workspace');
        assert.equal(persisted.capabilities.desktopGrouped,true);
        if(outcome==='rpc_lost')throw new Error('fixture_prompt_reply_lost');
        if(outcome==='no_receipt')return undefined;
        if(outcome==='no_reply')return {noReply:true,sessionId};
        return {sessionId,text:'Desktop result.'};
      },
    };
    const running=runAgentSession({agent:{kind:'dsh',bin},mode:'secretary',cwd,prompt:'Owner request.',connectDesktop:async()=>desktop,
      turn:{onNative:receipt=>{order.push('native');assert.equal(registry.recordNative(sessionRef,{...receipt,operationId}).status,'recorded');},
        onStarted:()=>order.push('started')}});
    let result;
    if(outcome==='rpc_lost')await assert.rejects(running,/fixture_prompt_reply_lost/);
    // A Desktop prompt with no result may still be running: it surfaces as an error without a known process end.
    else if(outcome==='no_receipt')await assert.rejects(running,error=>/did not finish/.test(error.message) && error.processExited!==true);
    else result=await running;
    if(outcome==='no_reply')assert.equal(result,undefined,'a finished turn without a reply is a missing reply, not an error');
    assert.deepEqual(order,['workspace','create','native','prompt',
      ...(outcome==='completed' ? ['started'] : [])]);
    if(outcome==='completed')assert.equal(result.text,'Desktop result.');
    assert.equal(registry.session(sessionRef).nativeSessionId,'desktop-native');
    await assert.rejects(stat(join(cwd,'invocation.json')),{code:'ENOENT'},'an uncertain Desktop submission must never start a fallback CLI');
    assert.equal(registry.finishSession(sessionRef,{operationId,outcome:outcome==='completed'?'completed':'unknown',
      evidence:outcome==='completed'?{text:result.text}:undefined}).status,'recorded');
    assert.equal(registry.session(sessionRef).state,outcome==='completed'?'available':'unknown');
  });
});

test('Desktop does not submit a prompt or fall back if saving its native receipt fails',async t=>{
  const {cwd,bin}=await desktopFixture(t);let prompts=0;
  await assert.rejects(runAgentSession({agent:{kind:'dsh',bin},mode:'secretary',cwd,prompt:'Do not submit without a durable receipt.',
    connectDesktop:async()=>({workspaceFor:async()=> 'workspace-before-save',create:async()=> 'created-before-save',
      prompt:async()=>{prompts++;return undefined;}}),turn:{onNative:()=>{throw new Error('fixture_receipt_write_failed');}}}),/fixture_receipt_write_failed/);
  assert.equal(prompts,0);await assert.rejects(stat(join(cwd,'invocation.json')),{code:'ENOENT'});
});

test('a department DSH turn resumes its session in the running Desktop app instead of a headless CLI',async t=>{
  const {cwd}=await fixture(t,'desktop-engineering');
  const bin=await fakeCli(cwd,"process.stdout.write('unexpected headless fallback');");
  const prompts=[];
  const desktop={workspaceFor:async()=>{throw new Error('a resumed session needs no new workspace');},
    create:async()=>{throw new Error('a resumed session is not created again');},
    prompt:async(sessionId,text)=>{prompts.push({sessionId,text});return {sessionId,text:'Continued the research.'};}};
  const result=await runAgentSession({agent:{kind:'dsh',bin},mode:'engineering',cwd,prompt:'Continue.',connectDesktop:async()=>desktop,
    turn:{sessionId:'session-earlier-research'}});
  assert.equal(result.text,'Continued the research.');assert.equal(result.sessionId,'session-earlier-research');
  assert.deepEqual(prompts,[{sessionId:'session-earlier-research',text:'Continue.'}]);
  await assert.rejects(stat(join(cwd,'invocation.json')),{code:'ENOENT'},'the headless CLI is not started beside the Desktop app');
});

test('an unbounded DSH or Codex reviewer stops before invoking either Desktop or a process',async t=>{
  const {cwd}=await fixture(t,'review-no-tools');
  const bin=await fakeCli(cwd,"throw new Error('unexpected review process')");
  let desktopCalls=0;
  for (const kind of ['dsh', 'codex'])
    await assert.rejects(runAgentSession({agent:{kind,bin},mode:'review',cwd,prompt:'Review.',
      connectDesktop:async()=>{desktopCalls++;throw new Error('unexpected Desktop call');}}),/没有调用模型/);
  assert.equal(desktopCalls,0);
  await assert.rejects(stat(join(cwd,'invocation.json')),{code:'ENOENT'});
});

test('a new Desktop session is titled and grouped under the titled workspace; a refused title never stops the turn',async t=>{
  const {cwd,bin}=await desktopFixture(t);const renames=[];
  const desktop={workspaceFor:async()=> 'lab-workspace',create:async()=> 'lab-session',
    rename:async(target,title)=>{renames.push([target,title]);if('workspaceId' in target)throw new Error('title_taken');},
    prompt:async sessionId=>({sessionId,text:'Researched.'})};
  const result=await runAgentSession({agent:{kind:'dsh',bin},mode:'research',cwd,prompt:'Research.',connectDesktop:async()=>desktop,
    turn:{workspaceTitle:'实验室',title:'研究：本机部署'}});
  assert.equal(result.text,'Researched.');
  assert.deepEqual(renames,[[{workspaceId:'lab-workspace'},'实验室'],[{sessionId:'lab-session'},'研究：本机部署']]);
  renames.length=0;
  await runAgentSession({agent:{kind:'dsh',bin},mode:'research',cwd,prompt:'Again.',connectDesktop:async()=>desktop,
    turn:{sessionId:'lab-session',workspaceTitle:'实验室',title:'研究：本机部署'}});
  assert.deepEqual(renames,[],'a resumed session keeps its title');
});

test('engineering opens a DSH session in its project workspace with the ticket checkout as cwd', async () => {
  const project = await realpath(tmpdir());
  const cwd = await mkdtemp(join(project, 'perpetua-grouped-worktree-'));
  try {
    const calls = [];
    const result = await runAgentSession({agent:{kind:'dsh',bin:'unused'},mode:'engineering',cwd,prompt:'ticket',
      turn:{projectDirectory:project},
      connectDesktop:async()=>({
        workspaceFor:async path=>{calls.push(path);return 'project-group';},
        create:async target=>{calls.push(target);return 'ticket-session';},
        prompt:async sessionId=>({sessionId,text:'done'}),
      })});
    assert.deepEqual(calls,[project,{workspaceId:'project-group',cwd}]);
    assert.equal(result.receipt.cwd,cwd);
    assert.equal(result.receipt.nativeWorkspaceId,'project-group');
  } finally {
    await rm(cwd,{recursive:true,force:true});
  }
});

test('Codex engineering assigns its native thread to the registered project without changing cwd', async t => {
  const {root,cwd}=await fixture(t,'codex-project');
  const bin=join(root,'codex.mjs');
  const mutation=join(root,'mutation.json');
  await writeFile(bin, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
if (process.argv[2] === 'app-server') {
  for await (const line of createInterface({input:process.stdin})) {
    const {id,method,params}=JSON.parse(line);
    if (id===undefined) continue;
    const result=method==='project/list' ? {data:[{id:'parent',roots:[{path:${JSON.stringify(root)}}]}]} : {};
    if (method==='thread/metadata/update') writeFileSync(${JSON.stringify(mutation)},JSON.stringify(params));
    console.log(JSON.stringify({id,result}));
  }
} else {
  console.log(JSON.stringify({type:'thread.started', thread_id:'linked-ticket'}));
  console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message',text:process.cwd()}}));
}
`,{mode:0o700});
  const result=await runAgentSession({agent:{kind:'codex',bin},mode:'engineering',cwd,prompt:'ticket',
    turn:{projectDirectory:root}});
  assert.equal(result.text,await realpath(cwd));
  assert.deepEqual(JSON.parse(await readFile(mutation,'utf8')),{threadId:'linked-ticket',projectId:'parent'});
});

test('a moved operations directory gets a distinct DSH title without moving older sessions', async t=>{
  const {cwd,bin}=await desktopFixture(t);
  const names=[];
  const desktop={workspaceFor:async path=>{assert.equal(path,cwd);return 'new-operations-workspace';},
    create:async target=>{assert.deepEqual(target,{workspaceId:'new-operations-workspace'});return 'new-content-session';},
    rename:async(target,title)=>{
      assert.deepEqual(target,{workspaceId:'new-operations-workspace'});
      names.push(title);
      if(title==='内容创作部·公众号')throw new Error('dsh workspace/rename: title_taken');
    },
    moveWorktreeSession:async()=>{assert.fail('history must not move');},
    prompt:async sessionId=>({sessionId,text:'稿件结果'})};
  const req={agent:{kind:'dsh',bin},mode:'writer',cwd,prompt:'Write.',connectDesktop:async()=>desktop,
    turn:{workspaceTitle:'内容创作部·公众号',disambiguateWorkspaceTitle:true}};
  assert.equal((await runAgentSession(req)).receipt.nativeWorkspaceId,'new-operations-workspace');
  assert.equal((await runAgentSession(req)).text,'稿件结果');
  assert.equal(names[0],'内容创作部·公众号');
  assert.match(names[1],/^内容创作部·公众号（目录 [0-9a-f]{8}）$/);
  assert.deepEqual(names.slice(2),names.slice(0,2),'retrying in the same directory keeps the same name');
  names.length=0;
  await runAgentSession({...req,turn:{...req.turn,sessionId:'new-content-session'}});
  assert.deepEqual(names,[],'resuming a session never renames the workspace');
});

test('automatic DSH renewal cannot fall back to the unconfigured paid headless model',async t=>{
  const {root,cwd}=await fixture(t,'renew-secretary');
  const bin=await fakeCli(root,"throw new Error('unexpected launch')");
  const previous=process.env.DSH_HOME;
  process.env.DSH_HOME=join(root,'empty-dsh-home');
  t.after(()=>{if(previous===undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME=previous;});
  await assert.rejects(runAgentSession({agent:{kind:'dsh',bin},mode:'secretary',cwd,prompt:'Continue.',
    turn:{requireSelectedDshModel:true},connectDesktop:async()=>undefined}),/没有调用别的模型/);
  await assert.rejects(stat(join(cwd,'invocation.json')),{code:'ENOENT'});
});

test('the live read-only secretary runner uses a fresh headless DSH call and does not grant application tools',async t=>{
  const {root,cwd}=await fixture(t,'readonly-secretary');
  const bin=await fakeCli(root,
    "const args=process.argv.slice(2);const patch=await import('node:fs').then(fs=>fs.readFileSync(args[args.indexOf('--patch')+1],'utf8'));" +
    "writeFileSync(join(process.cwd(),'captured.patch'),patch);" +
    "if (prompt==='Unexpected tools.') console.log(JSON.stringify({type:'tool_call',name:'unexpected'}));" +
    "console.log(JSON.stringify({type:'final',sessionId:'separate-readonly',reason:{kind:'completed'},text:'只读答复。'}));");
  let desktopCalls=0;
  const previous=process.env.DSH_HOME;
  const profiles=join(root,'private-dsh','profiles','desktop');
  process.env.DSH_HOME=join(root,'private-dsh');
  t.after(()=>{if(previous===undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME=previous;});
  await mkdir(profiles,{recursive:true});
  const providerSettings=join(profiles,'cordis.patch.yml');
  const config=provider=>`- id: llm-pi-ai
  config:
    providers:
      fixture-gateway:
        api: openai-completions
        baseURL: http://127.0.0.1:4000/v1
- id: agent-default-model
  config:
    provider: ${provider}
    model: fixture-model
`;
  const req={agent:{kind:'dsh',bin},mode:'secretary-readonly',cwd,prompt:'Only explain the known state.',
    // Even if the caller supplies a Desktop connector without an opt-out, mode itself fences it.
    connectDesktop:async()=>{desktopCalls++;throw new Error('this runtime must not touch Desktop');}};
  await assert.rejects(runAgentSession(req),/没有调用别的模型/);
  await writeFile(providerSettings,config('deepseek-account'));
  await assert.rejects(runAgentSession(req),/没有调用别的模型/);
  await assert.rejects(stat(join(cwd,'invocation.json')),{code:'ENOENT'});
  await writeFile(providerSettings,config('fixture-gateway'));
  const out=await runAgentSession(req);
  assert.equal(out.text,'只读答复。');
  assert.equal(desktopCalls,0);
  const invocation=JSON.parse(await readFile(join(cwd,'invocation.json'),'utf8'));
  assert.equal(invocation.args[invocation.args.indexOf('--profile')+1],'headless');
  assert.equal(invocation.args[invocation.args.indexOf('--permission-mode')+1],'read-only');
  assert.equal(invocation.args[invocation.args.indexOf('--approval-policy')+1],'never');
  assert.equal(invocation.args.includes('--session-id'),false);
  const patch=await readFile(join(cwd,'captured.patch'),'utf8');
  assert.match(patch,/provider: fixture-gateway/);
  assert.match(patch,/model: fixture-model/);
  for (const plugin of ['tool-bash','tool-fs','tool-jobs','tool-web','mcp-resources','tool-subagent'])
    assert.match(patch,new RegExp('^- id: '+plugin+'\n  disabled: true$','m'));
  await assert.rejects(runAgentSession({...req,turn:{sessionId:'original-writable-session'}}),/fresh DSH session/);
  await assert.rejects(runAgentSession({...req,prompt:'Unexpected tools.'}),/意外工具事件/);
});

test('two DSH writers starting at the project root only pass the shared workspace ID',async t=>{
  const project=await mkdtemp(join(await realpath(tmpdir()),'perpetua-editorial-'));
  t.after(()=>rm(project,{recursive:true,force:true}));
  const targets=[];
  const desktop={workspaceFor:async path=>{assert.equal(path,project);return 'wechat';},
    create:async target=>{targets.push(target);return 'writer-'+targets.length;},
    prompt:async sessionId=>({sessionId,text:'done'})};
  for(const article of ['first','second']){
    const cwd=project;
    const {receipt}=await runAgentSession({agent:{kind:'dsh',bin:'unused'},mode:'writer',cwd,prompt:'write drafts/'+article+'/final.md',
      turn:{projectDirectory:project},connectDesktop:async()=>desktop});
    assert.equal(receipt.nativeWorkspaceId,'wechat');
    assert.equal(receipt.cwd,cwd);
    assert.deepEqual(targets.at(-1),{workspaceId:'wechat'});
  }
});

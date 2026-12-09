import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { EngineeringDelivery } from '../dist/business/engineering/index.js';
import { IdeaExploration } from '../dist/business/lab/index.js';
import { EmployeeTeam } from '../dist/core/employee-team.js';
import { Governance } from '../dist/core/governance.js';
import { ImChannels } from '../dist/core/im-channels.js';
import { presentationDigest } from '../dist/core/secretary-presentations.js';
import { scopedMessageId } from '../dist/core/pika-message-store.js';
import { SecretaryAgent } from '../dist/core/secretary-agent.js';
import { Storage } from '../dist/core/storage.js';
import { WorkspaceRegistry } from '../dist/core/workspace-registry.js';

async function setup(t,{legacySession=false}={}) {
  const root=await mkdtemp(join(tmpdir(),'perpetua-secretary-workspaces-'));
  const dataDirectory=join(root,'data'),legacyHome=join(dataDirectory,'secretary');await mkdir(legacyHome,{recursive:true});
  const legacyMemory='# Secretary memory\n\nKeep the existing Owner notes.\n';
  await writeFile(join(legacyHome,'memory.md'),legacyMemory);await writeFile(join(legacyHome,'legacy-note.txt'),'Unmoved legacy material.\n');
  const storage=await Storage.open(':memory:'),clock={value:Date.parse('2026-12-04T01:00:00Z')},now=()=>clock.value;
  t.after(async()=>{storage.close();await rm(root,{recursive:true,force:true});});
  const governance=new Governance(storage,{now}),team=new EmployeeTeam(storage.db,'owner',now);team.initializeDefaults();
  const assigned=team.resolveRecipient({role:'secretary'});assert.equal(assigned.status,'resolved');
  const employeeId=assigned.employeeId;
  for(const [index,command] of [
    {type:'CreateProject',payload:{title:'Alpha project',workspace:join(root,'alpha')}},
    {type:'ActivateCharter',expectedVersion:1,payload:{purpose:'A bounded existing project.',reportIntervalMs:60_000}},
  ].entries())assert.equal(governance.command('owner',{version:1,commandId:'fixture-project-'+index,projectId:'alpha',...command}).verdict,'allow');
  if(legacySession)storage.db.prepare('INSERT INTO secretary_sessions(owner_id,agent,session_id,started_at,turns) VALUES (?,?,?,?,?)')
    .run('owner','codex','legacy-secretary-native',now()-1000,2);
  const calls=[],quotaChecks=[];
  let agent={kind:'codex',bin:'unused-real-agent'},registry=new WorkspaceRegistry(storage.db,'owner',{dataDirectory,now});
  let respond=async(_input,call)=>({text:'Saved secretary answer '+calls.length+'.',sessionId:call.nativeSessionId});
  let quotaHook=async()=>{},running=async()=>undefined,observe=async()=>undefined,pid,started=()=>'Sun Dec  6 06:00:00 2026';
  const lab=new IdeaExploration(storage.db,governance,{now});
  const delivery=new EngineeringDelivery(storage.db,governance,'owner',()=>undefined,undefined,undefined,now);
  const config={workspace:legacyHome,now,exploration:lab,delivery,dispatch:(input,stillAuthorized)=>delivery.dispatch(input,stillAuthorized),agent:()=>agent,notify:async()=>{},sessionRunning:(...args)=>running(...args),processStart:value=>started(value),
    observeDshTurn:(...args)=>observe(...args),
    checkQuota:async kind=>{quotaChecks.push(kind);await quotaHook(kind);},
    turn:async input=>{
      const nativeSessionId=input.sessionId ?? input.agent.kind+'-secretary-native-'+(calls.length+1);
      const call={workspace:input.workspace,sessionId:input.sessionId,nativeSessionId,agent:input.agent.kind,prompt:input.prompt,
        self:await readFile(join(input.workspace,'context','self.md'),'utf8')};
      calls.push(call);
      if (pid) input.turn?.onStarted?.(pid);
      input.turn?.onNative?.({backend:input.agent.kind,cwd:input.workspace,nativeSessionId,
        capabilities:{persistent:true,historyReadable:false,resumable:true,openable:false}});
      return respond(input,call);
    },
  };
  const restart=()=>{
    registry=new WorkspaceRegistry(storage.db,'owner',{dataDirectory,now});
    return new SecretaryAgent(storage.db,governance,'owner',{...config,workspaces:registry});
  };
  const secretary=restart();
  return {root,dataDirectory,legacyHome,legacyMemory,storage,clock,governance,team,employeeId,calls,quotaChecks,secretary,restart,lab,delivery,
    get registry(){return registry;},setAgent:value=>{agent=value;},setResponder:value=>{respond=value;},setQuotaHook:value=>{quotaHook=value;},setRunning:value=>{running=value;},setObserve:value=>{observe=value;},setPid:value=>{pid=value;},setStarted:value=>{started=value;}};
}

test('chat exposes the admitted batch without showing later arrivals as running', async t => {
  const { secretary, setResponder } = await setup(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  setResponder(async (_input, call) => {
    entered.resolve();
    await release.promise;
    return { text: 'Finished batch.', sessionId: call.nativeSessionId };
  });
  secretary.say('first', 'one');
  secretary.say('second', 'two');
  assert.deepEqual(secretary.chatState().activeMessageIds, []);
  const running = secretary.answerNext();
  try {
    await Promise.race([entered.promise, running.then(() => assert.fail('batch did not enter the worker'))]);
    secretary.say('arrives while running', 'three');
    const snapshot = secretary.chatState();
    assert.deepEqual(snapshot.activeMessageIds, ['one','two']);
    assert.deepEqual(snapshot.messages.filter(row => row.state === 'thinking').map(row => row.id), ['one','two','three']);
  } finally { release.resolve(); await running; }
  assert.deepEqual(secretary.chatState().activeMessageIds, []);
  assert.deepEqual(secretary.chatState().messages.filter(row => row.state === 'thinking').map(row => row.id), ['three']);
});

test('the secretary calls its adapter only after the same operation durably owns its cost and launch',async t=>{
  const context=await setup(t),{secretary,storage}=context;
  context.setResponder(async(input,call)=>{
    const saved=storage.db.prepare(`SELECT a.state,a.cost_ref,b.state AS cost_state,u.state AS use_state
      FROM execution_attempts a JOIN department_calls b ON b.id=a.cost_ref
      JOIN workspace_session_uses u ON u.owner_id=a.owner_id AND u.operation_id=a.operation_id
      WHERE a.owner_id=? AND a.operation_id=?`).get('owner','secretary-message:cost-linked');
    assert.equal(saved.state,'running','native-session proof has been recorded by the injected adapter');
    assert.equal(saved.cost_ref,input.record.callId);
    assert.equal(saved.cost_state,'held');
    assert.equal(saved.use_state,'launching');
    return {text:'Exact call acknowledged.',sessionId:call.nativeSessionId};
  });
  secretary.say('Check the cost identity.','cost-linked');
  assert.equal(await secretary.answerNext(),true);
  assert.equal(secretary.messages(1,'cost-linked')[0].reply,'Exact call acknowledged.');
  const row=storage.db.prepare(`SELECT a.state,b.state AS cost_state FROM execution_attempts a JOIN department_calls b
    ON b.id=a.cost_ref WHERE a.owner_id=? AND a.operation_id=?`).get('owner','secretary-message:cost-linked');
  assert.deepEqual({...row},{state:'completed',cost_state:'settled'});
});

test('the tracked secretary preserves the legacy home and native conversation across messages and restart',async t=>{
  const context=await setup(t,{legacySession:true}),{secretary,calls,employeeId,legacyHome,legacyMemory,storage,clock}=context;
  secretary.say('First Owner message.','legacy-message-one');assert.equal(await secretary.answerNext(),true);
  clock.value+=1000;const restarted=context.restart();
  restarted.say('Second Owner message.','legacy-message-two');assert.equal(await restarted.answerNext(),true);
  assert.deepEqual(calls.map(call=>call.sessionId),['legacy-secretary-native','legacy-secretary-native']);
  assert.ok(calls.every(call=>call.workspace===legacyHome));
  assert.equal(await readFile(join(legacyHome,'memory.md'),'utf8'),legacyMemory);
  assert.equal(await readFile(join(legacyHome,'legacy-note.txt'),'utf8'),'Unmoved legacy material.\n');
  const homes=context.registry.overview({employeeId}).personalSpaces;
  assert.equal(homes.length,1);assert.equal(homes[0].path,legacyHome);
  const sessions=context.registry.sessions({employeeId});assert.equal(sessions.length,1);
  assert.equal(sessions[0].scopeKind,'owner');assert.equal(sessions[0].projectId,null);
  assert.equal(sessions[0].taskRef,'secretary:'+employeeId);assert.equal(sessions[0].nativeSessionId,'legacy-secretary-native');
  assert.deepEqual(sessions[0].uses.map(use=>use.operationId),['secretary-message:legacy-message-one','secretary-message:legacy-message-two']);
  assert.equal(sessions[0].sourceRef,'secretary_sessions:owner');
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM department_calls').get().n,2);
  assert.deepEqual(context.quotaChecks,['codex','codex']);
  assert.equal(restarted.session().turns,4);
});

test('withdrawing a general memory during quota admission refreshes the actual context and starts a fresh native conversation',async t=>{
  const context=await setup(t),{team,employeeId,clock,secretary,calls}=context;
  const marker='Use this remembered preference only while it remains current.';
  assert.equal(team.memories.record({employeeId,memoryId:'general-note',text:marker,sourceRef:'Owner preference',sourceDigest:'a'.repeat(64),
    validUntil:clock.value+60_000}).status,'recorded');
  assert.equal(team.memories.record({employeeId,memoryId:'project-note',projectId:'alpha',text:'PROJECT-ONLY-NOTE',sourceRef:'Project observation',
    sourceDigest:'b'.repeat(64),validUntil:clock.value+60_000}).status,'recorded');
  secretary.say('Use the current general context.','memory-message-one');assert.equal(await secretary.answerNext(),true);
  assert.match(calls[0].self,new RegExp(marker));assert.doesNotMatch(calls[0].self,/PROJECT-ONLY-NOTE/);
  const first=context.registry.sessions({employeeId})[0];
  context.setQuotaHook(async()=>{
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(team.memories.withdraw({employeeId,memoryId:'general-note',expectedVersion:1}),true);
  });
  clock.value+=1000;secretary.say('Continue with the current profile.','memory-message-two');
  assert.equal(await secretary.answerNext(),true);
  assert.equal(calls.length,2);assert.equal(calls[1].sessionId,null,'a previously consumed memory is not resumed into the next native context');
  assert.doesNotMatch(calls[1].prompt,/Use the current general context/, 'the old conversation is not replayed after its memory was withdrawn');
  assert.doesNotMatch(calls[1].self,new RegExp(marker));assert.doesNotMatch(calls[1].self,/PROJECT-ONLY-NOTE/);
  assert.match(calls[1].prompt,/先读 AGENTS\.md 和 memory\.md/);
  const current=context.registry.sessions({employeeId}).find(session=>session.nativeSessionId===calls[1].nativeSessionId);
  assert.ok(current);assert.notEqual(current.sessionRef,first.sessionRef);assert.equal(current.predecessorSessionRef,first.sessionRef);
  assert.notEqual(current.contextDigest,first.contextDigest);
  assert.equal(context.registry.session(first.sessionRef).nativeSessionId,calls[0].nativeSessionId,'the old native record remains available for audit');
  assert.deepEqual(context.quotaChecks,['codex','codex'],'each actual invocation checks quota once, including the refreshed admission');
});

test('a completed secretary receipt replays after a tool changes the project and the message acknowledgement is interrupted',async t=>{
  const context=await setup(t),{secretary,storage,clock,governance}=context;
  const abort=new AbortController(),messageId='completed-before-message-commit';let toolInvocations=0;
  context.setResponder(async(input,call)=>{
    toolInvocations++;
    const tool=await promisify(execFile)(join(input.workspace,'perpetua'),['pause','alpha'],{cwd:input.workspace,encoding:'utf8',timeout:10_000});
    assert.match(tool.stdout,/暂停|停/);
    abort.abort();
    return {text:'The pause was recorded; this is the durable final answer.',sessionId:call.nativeSessionId};
  });
  secretary.say('Pause alpha.','completed-before-message-commit');
  assert.equal(await secretary.answerNext(abort.signal),false,'the message acknowledgement is interrupted after a successful native call');
  assert.equal(secretary.messages(30,messageId)[0].state,'thinking');
  assert.equal(governance.status('owner').find(project=>project.id==='alpha').state,'paused');
  const saved=context.registry.sessions().flatMap(session=>session.uses).find(use=>use.operationId==='secretary-message:'+messageId);
  assert.equal(saved.state,'finished');assert.equal(saved.receipt.outcome,'completed');
  assert.equal(context.registry.readArtifact(saved.receipt.outputRef).content,'The pause was recorded; this is the durable final answer.');
  const projectVersion=governance.status('owner').find(project=>project.id==='alpha').version;
  clock.value+=1000;const restarted=context.restart();
  assert.equal(await restarted.answerNext(),true);
  assert.equal(context.calls.length,1);assert.equal(toolInvocations,1,'the original tool action is not repeated');
  assert.equal(context.quotaChecks.length,1,'a stored answer is not a new provider admission');
  const recovered=restarted.messages(30,messageId)[0];assert.equal(recovered.state,'answered');
  assert.equal(recovered.reply,'The pause was recorded; this is the durable final answer.');
  assert.equal(governance.status('owner').find(project=>project.id==='alpha').version,projectVersion);
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM department_calls').get().n,1);
  assert.equal(storage.db.prepare("SELECT count(*) AS n FROM secretary_tool_receipts WHERE state='completed'").get().n,1);
});

test('a secretary answer larger than the receipt limit is retained as an Owner-scoped artifact and replays without another invocation',async t=>{
  const context=await setup(t),{secretary,employeeId,clock}=context;
  const abort=new AbortController(),messageId='large-completed-answer';
  const output='A complete durable answer.\n'+'x'.repeat(180_000)+'\nThe original final line.';
  context.setResponder(async(_input,call)=>{abort.abort();return {text:output,sessionId:call.nativeSessionId};});
  secretary.say('Return the complete saved result.',messageId);
  assert.equal(await secretary.answerNext(abort.signal),false);
  assert.equal(secretary.messages(30,messageId)[0].state,'thinking');
  const session=context.registry.sessions({employeeId})[0];
  const use=session.uses.find(item=>item.operationId==='secretary-message:'+messageId);
  assert.equal(use.state,'finished');assert.equal(use.receipt.outcome,'completed');
  assert.equal(typeof use.receipt.outputRef,'string','the complete answer is referenced from durable material');
  assert.ok(JSON.stringify(use.receipt).length<128_000,'the call receipt remains within its existing limit even when the answer is large');
  const material=context.registry.readArtifact(use.receipt.outputRef);
  assert.equal(material.status,'read',JSON.stringify(material));assert.equal(material.content,output);
  assert.equal(material.artifact.employeeId,employeeId);assert.equal(material.artifact.sessionRef,session.sessionRef);
  assert.equal(material.artifact.projectId,null,'Owner coordination must not borrow an unrelated business project to store its answer');
  clock.value+=1000;const restarted=context.restart();
  assert.equal(await restarted.answerNext(),true);assert.equal(context.calls.length,1);assert.equal(context.quotaChecks.length,1);
  const message=restarted.messages(30,messageId)[0];assert.equal(message.state,'answered');assert.equal(message.reply,output.slice(0,8000));
  assert.equal(context.registry.readArtifact(use.receipt.outputRef).content,output,'the full artifact survives the message display limit');
});

test('an unknown invocation waits without repeating and reports an uncertain result after it stops',async t=>{
  const context=await setup(t),{secretary,employeeId,clock,calls}=context;
  context.setResponder(async()=>{throw new Error('desktop connection lost');});
  secretary.say('The execution result will be lost.','unknown-first');
  assert.equal(await secretary.answerNext(),false);
  assert.equal(secretary.messages(30,'unknown-first')[0].state,'thinking');
  assert.match(secretary.waiting(),/自动重试/);
  const unknown=context.registry.sessions({employeeId})[0];
  assert.equal(unknown.state,'unknown');assert.equal(unknown.nativeSessionId,calls[0].nativeSessionId);
  context.setAgent({kind:'claude',bin:'unused-other-agent'});
  const restarted=context.restart();restarted.say('New message.','unknown-next');
  context.setRunning(async()=>true);
  assert.equal(await restarted.answerNext(),false);
  assert.equal(restarted.messages(30,'unknown-first')[0].state,'thinking');
  assert.equal(calls.length,1,'backend changes cannot repeat an uncertain operation');
  clock.value+=20_000;context.setRunning(async()=>false);
  assert.equal(await restarted.answerNext(),true);
  assert.match(restarted.messages(30,'unknown-first')[0].reply,/结果未能确认/);
  assert.doesNotMatch(restarted.messages(30,'unknown-first')[0].reply,/核对原会话|再说一次|秘书暂时无法处理/);
  assert.equal(calls.length,1,'an uncertain operation is not repeated after it stops');
  context.setResponder(async(_input,call)=>({text:'Recovered.',sessionId:call.nativeSessionId}));
  assert.equal(await restarted.answerNext(),true);
  assert.equal(restarted.messages(30,'unknown-next')[0].state,'answered');
});

test('a stopped secretary reply reports exact committed Lab decisions after restart without replay',async t=>{
  const context=await setup(t),{secretary,lab,governance,storage,clock,calls}=context;
  const version=governance.status('owner').find(p=>p.id==='alpha').version;
  assert.equal(governance.command('owner',{version:1,commandId:'lab-handover',projectId:'alpha',expectedVersion:version,
    type:'RecordProjectDirective',payload:{kind:'handover',payload:{department:'lab'}}}).verdict,'allow');
  for(const [index,command] of [
    {type:'CreateProject',payload:{title:'Beta project',workspace:context.root}},
    {type:'ActivateCharter',expectedVersion:1,payload:{purpose:'Scoped Lab integration.',reportIntervalMs:60_000}},
    {type:'RecordProjectDirective',expectedVersion:2,payload:{kind:'handover',payload:{department:'lab'}}},
  ].entries()) assert.equal(governance.command('owner',{version:1,commandId:'beta-fixture-'+index,projectId:'beta',...command}).verdict,'allow');
  const start=(id,projectId='alpha')=>{
    const capture=lab.capture('owner',{ideaId:id,text:'Fixture '+id,messageId:id});
    assert.equal(capture.status,'captured');
    const result=lab.start('owner',{requestId:'start-'+id,ideaId:id,expectedVersion:capture.version,projectId,
      question:'Question '+id,criteria:'Check one fixture.'});
    assert.equal(result.status,'accepted',result.reason);
    assert.match(result.ticketKey,/^[A-Z]+-\d{5}$/);
    return result.ticketKey;
  };
  const prior=start('earlier'),a=start('first'),b=start('second'),pending=start('unconfirmed','beta');
  const pendingPrefix=pending.split('-')[0];
  const run=promisify(execFile);
  const close=(workspace,id,action='discard')=>run(join(workspace,'perpetua'),['idea-decide',id,'--spec',
    JSON.stringify({expectedVersion:lab.detail('owner',id).version,action,...(action==='park'?{reviewAt:clock.value+1}:{}),reason:'Owner asked to close the fixture.'})],
    {cwd:workspace,encoding:'utf8'});
  context.setAgent({kind:'dsh',bin:'unused-dsh'});
  secretary.say('关闭 '+prior,'earlier-message');
  context.setResponder(async ({workspace},call)=>{
    await close(workspace,'earlier');
    return {text:'Earlier one closed.',sessionId:call.nativeSessionId};
  });
  assert.equal(await secretary.answerNext(),true);
  storage.db.exec(`CREATE TEMP TRIGGER fixture_stop_before_tool_reply BEFORE UPDATE ON secretary_tool_receipts
    WHEN NEW.state='completed' AND json_valid(json_extract(NEW.response,'$.output'))
      AND json_extract(json_extract(NEW.response,'$.output'),'$.ideaId')='second'
    BEGIN SELECT RAISE(ABORT,'fixture lost acknowledgement'); END`);
  secretary.say('关闭 '+a+' 和 '+b,'two-closings');
  secretary.say('另外关闭 '+pendingPrefix,'remaining-closing');
  context.setResponder(async ({workspace})=>{
    await close(workspace,'first');
    await assert.rejects(close(workspace,'second'),/fixture lost acknowledgement/);
    throw new Error('fixture desktop connection lost before final reply');
  });
  assert.equal(await secretary.answerNext(),false);
  assert.equal(lab.detail('owner','first').state,'discarded');
  assert.equal(lab.detail('owner','second').state,'discarded');
  assert.notEqual(lab.detail('owner','unconfirmed').state,'discarded');
  const actions=storage.db.prepare("SELECT state FROM secretary_tool_receipts WHERE message_id='two-closings' ORDER BY rowid").all();
  assert.deepEqual(actions.map(row=>row.state),['completed','started']);
  storage.db.exec('DROP TRIGGER fixture_stop_before_tool_reply');
  context.setRunning(async()=>false);
  clock.value+=20_000;
  const resumed=context.restart();
  assert.equal(await resumed.answerNext(),true);
  assert.equal(calls.length,2,'the interrupted secretary turn did not run twice');
  assert.equal(resumed.messages(1,'two-closings')[0].reply,null,'the reply belongs to the end of the same stored batch');
  const recovered=resumed.messages(1,'remaining-closing')[0];
  assert.equal(recovered.state,'failed','domain success does not rewrite the native turn state');
  assert.deepEqual(recovered.presented,[],'the fallback presents no new decision');
  assert.match(recovered.reply,new RegExp(a+' 已关闭'));
  assert.match(recovered.reply,new RegExp(b+' 已关闭'));
  assert.match(recovered.reply,new RegExp(pending+' 的操作未确认'));
  assert.doesNotMatch(recovered.reply,new RegExp(prior+'|核对原会话|再说一次'));
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM idea_decisions').get().n,3);
  resumed.say('核对 '+pending+'（不能复述的内容）','no-effect');
  context.setResponder(async()=>{throw new Error('no effects recorded');});
  assert.equal(await resumed.answerNext(),false);
  clock.value+=20_000;
  assert.equal(await resumed.answerNext(),true);
  const fallback=resumed.messages(1,'no-effect')[0];
  assert.match(fallback.reply,new RegExp(pending+' 的操作，结果未能确认'));
  assert.doesNotMatch(fallback.reply,/不能复述|核对原会话|已关闭/);
  assert.equal(calls.length,3,'an empty recovery also does not start another invocation');
  const paused=start('later-resumed'), exact=start('still-closed');
  const other=start('ambiguous-prefix','beta');
  assert.notEqual(pending,other);
  resumed.say('先暂放 '+paused+'，另关闭 '+exact+' 和 '+pendingPrefix,'changed-after-commit');
  context.setResponder(async ({workspace})=>{
    await close(workspace,'later-resumed','park');
    await close(workspace,'still-closed');
    throw new Error('no final response after park');
  });
  assert.equal(await resumed.answerNext(),false);
  assert.equal(lab.detail('owner','later-resumed').state,'parked');
  clock.value+=20_000;
  const parked=lab.detail('owner','later-resumed');
  const later=lab.decide('owner',{ideaId:parked.id,expectedVersion:parked.version,action:'resume',
    decisionId:'independent-later-resume',reason:'The owner resumed the work separately.'});
  assert.equal(later.status,'decided');
  assert.equal(lab.detail('owner','later-resumed').state,'triaged');
  assert.equal(await resumed.answerNext(),true);
  const changed=resumed.messages(1,'changed-after-commit')[0].reply;
  assert.match(changed,/想法「Fixture later-resumed」 本轮曾暂放，现在已恢复/);
  assert.match(changed,new RegExp(exact+' 已关闭'));
  assert.match(changed,new RegExp('没确认 '+pendingPrefix+' 具体指哪张工单'));
  assert.doesNotMatch(changed,new RegExp(pending+'|'+other));
  assert.equal(calls.length,4,'no additional model turn during either recovery');

  const finalA=start('final-first'),finalB=start('final-second');
  resumed.say('关闭 '+finalA+' 和 '+finalB,'all-confirmed');
  context.setResponder(async ({workspace})=>{
    for(const ticket of [finalA,finalB]) {
      await assert.rejects(run(join(workspace,'perpetua'),['done',ticket],{cwd:workspace,encoding:'utf8'}),/现在不能算完成/);
    }
    await close(workspace,'final-first');
    await close(workspace,'final-second');
    throw new Error('no final response');
  });
  assert.equal(await resumed.answerNext(),false);
  const rejections=storage.db.prepare(`SELECT operation_id FROM secretary_tool_receipts
    WHERE message_id='all-confirmed' AND json_extract(response,'$.noEffect')='ticket_not_closable' ORDER BY rowid`).all();
  assert.equal(rejections.length,2,'both rejected attempts carried typed no-effect evidence');
  storage.db.prepare("UPDATE secretary_tool_receipts SET response=json_remove(response,'$.noEffect') WHERE operation_id=?")
    .run(rejections[0].operation_id); // The original incident used the older tool response format.
  clock.value+=20_000;
  assert.equal(await resumed.answerNext(),true);
  assert.equal(resumed.messages(1,'all-confirmed')[0].reply,
    '已核实：'+finalA+' 已关闭；'+finalB+' 已关闭。这轮没有重跑。');
  assert.equal(calls.length,5);
});

test('reassignment reconciles the original secretary and checks its own process record',async t=>{
  const context=await setup(t),{secretary,team,employeeId,clock,calls}=context;
  context.setPid(4242);context.setResponder(async()=>{throw new Error('desktop connection lost');});
  secretary.say('The original secretary started this.','reassigned-unknown');
  assert.equal(await secretary.answerNext(),false);
  const old=context.registry.sessions({employeeId})[0];assert.equal(old.state,'unknown');
  const replacement=team.save({name:'Replacement',department:'secretary',role:'secretary',runtime:'codex',instructions:'Coordinate.'});
  const role=team.overview().defaults.find(item=>item.role==='secretary');
  assert.equal(team.setRoleDefault({role:'secretary',employeeId:replacement,enabled:true,expectedVersion:role.version}),true);
  context.setPid(undefined);context.setRunning(async()=>false);
  context.setResponder(async(_input,call)=>({text:'New secretary available.',sessionId:call.nativeSessionId}));
  const restarted=context.restart();restarted.say('Next question.','reassigned-next');
  clock.value+=20_000;
  assert.equal(await restarted.answerNext(),false,'the old process is still alive even if the desktop is idle');
  assert.equal(restarted.messages(30,'reassigned-unknown')[0].state,'thinking');
  assert.equal(context.registry.session(old.sessionRef).state,'unknown');assert.equal(calls.length,1);
  context.setStarted(()=>undefined);clock.value+=20_000;
  assert.equal(await restarted.answerNext(),true,'the old operation is reconciled when its process has exited');
  assert.match(restarted.messages(30,'reassigned-unknown')[0].reply,/结果未能确认/);
  assert.equal(context.registry.session(old.sessionRef).uses[0].receipt.outcome,'failed');
  assert.equal(calls.length,1,'the original operation is not repeated');
  assert.equal(await restarted.answerNext(),true);
  assert.equal(restarted.messages(30,'reassigned-next')[0].state,'answered');
  assert.equal(calls[1].sessionId,null);assert.notEqual(calls[1].workspace,old.cwd);
});

// A message marked failed by an older installation may still have an unknown native turn.
async function oldUnknown(context,id) {
  context.setResponder(async()=>{throw new Error('desktop connection lost');});
  context.secretary.say('Earlier interrupted turn.',id);
  assert.equal(await context.secretary.answerNext(),false);
  context.storage.db.prepare("UPDATE secretary_messages SET state='failed' WHERE owner_id=? AND id=?").run('owner',id);
  context.clock.value+=20_000;
  context.setResponder(async(_input,call)=>({text:'Recovered.',sessionId:call.nativeSessionId}));
}

test('a blocked new message stays waiting, retries, and resumes the same idle session',async t=>{
  const context=await setup(t),{secretary,employeeId,clock,calls}=context;
  await oldUnknown(context,'lost-turn');
  const stuck=context.registry.sessions({employeeId})[0],asked=[];
  context.setRunning(async(backend,nativeSessionId)=>{asked.push([backend,nativeSessionId]);return true;});
  secretary.say('Still running?','waiting-message');
  assert.equal(await secretary.answerNext(),false);
  assert.equal(secretary.messages(30,'waiting-message')[0].state,'thinking');
  assert.deepEqual(asked[0],['codex',calls[0].nativeSessionId]);
  assert.equal(await secretary.answerNext(),false);assert.equal(asked.length,1,'probes are rate limited');
  context.setRunning(async()=>undefined);clock.value+=20_000;
  assert.equal(await secretary.answerNext(),false,'an unreachable backend does not settle the old turn');
  assert.equal(secretary.messages(30,'waiting-message')[0].state,'thinking');
  context.setRunning(async()=>false);clock.value+=20_000;
  assert.equal(await secretary.answerNext(),true);
  assert.equal(secretary.messages(30,'waiting-message')[0].state,'answered');
  assert.equal(calls.at(-1).sessionId,calls[0].nativeSessionId);
  const settled=context.registry.session(stuck.sessionRef).uses.find(use=>use.operationId==='secretary-message:lost-turn');
  assert.equal(settled.receipt.outcome,'failed');assert.equal(settled.receipt.evidence.processStopped,true);
});

test('an unknown CLI turn settles only when the recorded process exits or its PID is reused',async t=>{
  const context=await setup(t),{secretary,employeeId,clock}=context;
  context.setPid(4242);await oldUnknown(context,'lost-pid');context.setPid(undefined);
  const restarted=context.restart();
  context.setStarted(()=> 'Sun Dec  6 06:00:00 2026');clock.value+=60*60_000;
  restarted.say('Orphan still running?','orphan');assert.equal(await restarted.answerNext(),false);
  assert.equal(restarted.messages(30,'orphan')[0].state,'thinking');
  context.setStarted(()=> 'Mon Dec  7 09:00:00 2026');clock.value+=20_000;
  assert.equal(await restarted.answerNext(),true);
  assert.equal(restarted.messages(30,'orphan')[0].state,'answered');
  const old=context.registry.sessions({employeeId}).flatMap(item=>item.uses).find(use=>use.operationId==='secretary-message:lost-pid');
  assert.match(old.receipt.evidence.text,/进程已退出/);
});

test('an unknown CLI turn settles once its recorded process is gone',async t=>{
  const context=await setup(t),{employeeId}=context;
  context.setPid(4242);await oldUnknown(context,'lost-pid');context.setPid(undefined);context.setStarted(()=>undefined);
  const restarted=context.restart();restarted.say('Gone now?','orphan-gone');
  assert.equal(await restarted.answerNext(),true);
  const old=context.registry.sessions({employeeId}).flatMap(item=>item.uses).find(use=>use.operationId==='secretary-message:lost-pid');
  assert.match(old.receipt.evidence.text,/进程已退出/);
});

test('an unknown CLI turn without a recorded process waits until the safety deadline',async t=>{
  const context=await setup(t),{secretary,employeeId,clock}=context;
  await oldUnknown(context,'lost-cli');clock.value+=9*60_000;
  secretary.say('Too soon.','too-soon');assert.equal(await secretary.answerNext(),false);
  assert.equal(secretary.messages(30,'too-soon')[0].state,'thinking');
  clock.value+=60_000;assert.equal(await secretary.answerNext(),true);
  const old=context.registry.sessions({employeeId}).flatMap(item=>item.uses).find(use=>use.operationId==='secretary-message:lost-cli');
  assert.match(old.receipt.evidence.text,/超过 10 分钟没有启动进程/);
});

test('a DSH turn stays unknown while unreachable and recovers the pending message when idle',async t=>{
  const context=await setup(t),{secretary,employeeId,clock,calls}=context;
  context.setAgent({kind:'dsh',bin:'unused-dsh'});await oldUnknown(context,'lost-dsh');
  context.setRunning(async()=>undefined);clock.value+=60*60_000;
  secretary.say('Still there?','unreachable');assert.equal(await secretary.answerNext(),false);
  assert.equal(secretary.messages(30,'unreachable')[0].state,'thinking');
  context.setRunning(async()=>false);clock.value+=20_000;assert.equal(await secretary.answerNext(),true);
  assert.equal(secretary.messages(30,'unreachable')[0].state,'answered');
  assert.equal(calls.at(-1).sessionId,calls[0].nativeSessionId);
  const old=context.registry.sessions({employeeId}).flatMap(item=>item.uses).find(use=>use.operationId==='secretary-message:lost-dsh');
  assert.match(old.receipt.evidence.text,/已空闲/);
});

test('headless DSH stays unknown while its process lives even if the app says idle',async t=>{
  const context=await setup(t),{employeeId,clock}=context;
  context.setAgent({kind:'dsh',bin:'unused-dsh'});context.setPid(5151);await oldUnknown(context,'lost-headless');context.setPid(undefined);
  context.setRunning(async()=>false);const restarted=context.restart();
  restarted.say('Still writing?','headless-alive');assert.equal(await restarted.answerNext(),false);
  assert.equal(restarted.messages(30,'headless-alive')[0].state,'thinking');
  context.setStarted(()=>undefined);clock.value+=20_000;assert.equal(await restarted.answerNext(),true);
  const old=context.registry.sessions({employeeId}).flatMap(item=>item.uses).find(use=>use.operationId==='secretary-message:lost-headless');
  assert.match(old.receipt.evidence.text,/进程已退出/);
});

for (const outcome of ['failed','completed']) {
  test('a restarted secretary recovers the exact DSH turn: '+outcome,async t=>{
    const context=await setup(t),{secretary,clock,calls}=context;
    const checkpoint={afterSeq:12,promptDigest:'a'.repeat(64)};
    context.setAgent({kind:'dsh',bin:'unused-dsh'});
    context.setRunning(async()=>assert.fail('a tracked turn must not use global idle'));
    context.setResponder(async input=>{
      input.turn.onDshTurn(checkpoint);
      throw new Error('desktop connection lost');
    });
    secretary.say('Image turn received by DSH.','exact-old');
    assert.equal(await secretary.answerNext(),false);
    const oldSession=context.registry.sessionForOperation('secretary-message:exact-old');
    assert.deepEqual(oldSession.uses[0].dshCheckpoint,checkpoint);
    const restarted=context.restart();
    assert.equal(await restarted.answerNext(),false,'without exact end evidence there is still no result');
    assert.match(restarted.waiting(), /不会重发/);
    assert.equal(calls.length,1);
    context.setObserve(async(id,saved)=>{
      assert.equal(id,oldSession.nativeSessionId);
      assert.deepEqual(saved,checkpoint);
      return outcome==='failed'?{state:'failed',reason:'image_unscreenable'}:{state:'completed',text:'Restored without replay.'};
    });
    context.setResponder(async(_input,call)=>({text:'New text answer.',sessionId:call.nativeSessionId}));
    clock.value+=20_000;
    assert.equal(await restarted.answerNext(),true);
    const oldMessage=restarted.messages(30,'exact-old')[0];
    assert.equal(oldMessage.state,outcome==='failed'?'failed':'answered');
    if (outcome==='completed') assert.equal(oldMessage.reply,'Restored without replay.');
    assert.equal(calls.length,1,'never resubmit the recovered message');
    const finished=context.registry.sessionForOperation('secretary-message:exact-old');
    assert.equal(finished.uses[0].receipt.outcome,outcome);
    if (outcome==='failed') assert.equal(finished.state,'unavailable');
    restarted.say('New plain text.','exact-new');
    assert.equal(await restarted.answerNext(),true);
    assert.equal(calls[1].sessionId,outcome==='failed'?null:oldSession.nativeSessionId);
  });
}

test('messages he sends in a row are read together and answered once, without mixing Feishu and the desktop',async t=>{
  const context=await setup(t),{secretary,calls}=context;
  secretary.say('先看下公众号那篇','desk-1');secretary.say('再看看 alphaagents 卡在哪','desk-2');
  const source={channel:'feishu',account:'fixture-app',binding:'fixture-binding',thread:'fixture-owner-thread',eventId:'om_1'};
  const externalId=scopedMessageId(source);
  secretary.say('手机上问一句',externalId,[],source);secretary.say('还有一句','desk-3');
  assert.equal(await secretary.answerNext(),true);
  assert.equal(calls.length,1);
  assert.match(calls[0].prompt,/\[老板说\]（他连发了 3 条/,'the batch keeps the marker that lets the secretary act on his words');
  assert.match(calls[0].prompt,/1\. 先看下公众号那篇\n2\. 再看看 alphaagents 卡在哪\n3\. 还有一句/);
  assert.doesNotMatch(calls[0].prompt,/手机上问一句/,'a Feishu message is answered on Feishu, not under a desktop message');
  const state=id=>secretary.messages(30,id)[0];
  assert.deepEqual(['desk-1','desk-2'].map(id=>[state(id).state,state(id).reply]),[['answered',null],['answered',null]]);
  assert.equal(state('desk-3').reply,'Saved secretary answer 1.');
  assert.equal(state(externalId).state,'thinking');
  assert.equal(await secretary.answerNext(),true);
  assert.equal(calls.length,2);assert.match(calls[1].prompt,/\[老板说\] 手机上问一句/);
  assert.equal(state(externalId).state,'answered');
});

test('different Feishu bindings never share a live or recovered owner-message batch',async t=>{
  const context=await setup(t),{secretary,calls,clock}=context;
  const send=(binding,thread,eventId,content)=>{
    const source={channel:'feishu',account:'fixture-app',binding,thread,eventId};
    return secretary.say(content,scopedMessageId(source),[],source);
  };
  const first=send('first-binding','original-thread','event-a','旧绑定一');
  const other=send('replacement-binding','replacement-thread','event-b','新绑定');
  const last=send('first-binding','original-thread','event-c','旧绑定二');
  const abort=new AbortController();
  context.setResponder(async(_input,call)=>{abort.abort();return {text:'旧绑定回复',sessionId:call.nativeSessionId};});
  assert.equal(await secretary.answerNext(abort.signal),false);
  assert.match(calls[0].prompt,/1\. 旧绑定一\n2\. 旧绑定二/);
  assert.doesNotMatch(calls[0].prompt,/新绑定/);
  clock.value-=60_000;
  const late=send('first-binding','original-thread','event-d','更晚接收的消息');
  context.setResponder(async(_input,call)=>({text:'随后回复',sessionId:call.nativeSessionId}));
  const restarted=context.restart();
  assert.equal(await restarted.answerNext(),true);
  assert.equal(calls.length,1,'a backward wall-clock step neither replays nor changes the claimed range');
  const state=id=>restarted.messages(1,id)[0];
  assert.equal(state(first).state,'answered');
  assert.equal(state(last).reply,'旧绑定回复');
  assert.equal(state(other).state,'thinking');
  assert.equal(state(late).state,'thinking');
  assert.equal(await restarted.answerNext(),true);
  assert.match(calls[1].prompt,/\[老板说\] 新绑定/);
  assert.doesNotMatch(calls[1].prompt,/更晚接收的消息/);
});

test('a saved answer for a batch covers only the messages that turn read; later ones wait for the next turn',async t=>{
  const context=await setup(t),{secretary,calls}=context;
  const abort=new AbortController();
  context.setResponder(async(_input,call)=>{abort.abort();return {text:'Answer to one and two.',sessionId:call.nativeSessionId};});
  secretary.say('一','batch-1');secretary.say('二','batch-2');
  assert.equal(await secretary.answerNext(abort.signal),false,'the acknowledgement is interrupted after the turn completed');
  secretary.say('三','batch-3');
  context.setResponder(async(_input,call)=>({text:'Answer to three.',sessionId:call.nativeSessionId}));
  const restarted=context.restart();
  assert.equal(await restarted.answerNext(),true);
  assert.equal(calls.length,1,'the saved answer is replayed, not asked again');
  const state=id=>restarted.messages(30,id)[0];
  assert.deepEqual([state('batch-1').state,state('batch-2').reply],['answered','Answer to one and two.']);
  assert.equal(state('batch-3').state,'thinking','a message the turn never saw is not marked answered');
  assert.equal(await restarted.answerNext(),true);
  assert.equal(calls.length,2);assert.match(calls[1].prompt,/\[老板说\] 三/);
  assert.equal(state('batch-3').reply,'Answer to three.');
});

test('an old status message in a completed batch cannot split its unacknowledged receipt after restart', async t => {
  const context = await setup(t), { secretary, calls, storage } = context;
  const abort = new AbortController();
  context.setResponder(async (_input, call) => { abort.abort(); return { text: 'Saved answer.', sessionId: call.nativeSessionId }; });
  secretary.say('Carry out this action once.', 'legacy-status-first');
  secretary.say('What is the status?', 'legacy-status-end');
  assert.equal(await secretary.answerNext(abort.signal), false);
  // A status command admitted before the local fast lane could be part of a sealed batch.
  storage.db.prepare('UPDATE secretary_messages SET text=? WHERE id=?').run('/状态', 'legacy-status-end');
  const restarted = context.restart();
  assert.equal(await restarted.answerNext(), true);
  assert.equal(restarted.messages(30, 'legacy-status-first')[0].state, 'answered');
  assert.equal(restarted.messages(30, 'legacy-status-end')[0].reply, 'Saved answer.');
  assert.equal(await restarted.answerNext(), false);
  assert.equal(calls.length, 1, 'never run an existing owner action under a new operation ID');
});

test('a finished turn without a reply fails that message only and the next message resumes the native session',async t=>{
  const context=await setup(t),{secretary,employeeId}=context;
  context.setResponder(async()=>undefined);
  secretary.say('This turn returns no reply.','no-reply');assert.equal(await secretary.answerNext(),true);
  assert.equal(secretary.messages(30,'no-reply')[0].state,'failed');
  const [failed]=context.registry.sessions({employeeId});
  assert.equal(failed.uses[0].state,'finished');assert.equal(failed.uses[0].receipt.outcome,'failed');
  assert.equal(failed.state,'available');
  context.setResponder(async(_input,call)=>({text:'Back to work.',sessionId:call.nativeSessionId}));
  secretary.say('Are you there?','after-no-reply');assert.equal(await secretary.answerNext(),true);
  assert.equal(secretary.messages(30,'after-no-reply')[0].state,'answered');
  assert.equal(context.calls.length,2);assert.equal(context.calls[1].sessionId,context.calls[0].nativeSessionId);
  assert.equal(context.registry.sessions({employeeId}).length,1);
});

test('a CLI that exited with an error fails the turn instead of blocking later messages',async t=>{
  const context=await setup(t),{secretary,employeeId}=context;
  context.setResponder(async()=>{const error=new Error('Command failed: exit 1');Object.defineProperty(error,'processExited',{value:true});throw error;});
  secretary.say('The CLI exits with an error.','cli-exit');assert.equal(await secretary.answerNext(),true);
  assert.equal(context.registry.sessions({employeeId})[0].uses[0].receipt.outcome,'failed');
  context.setResponder(async(_input,call)=>({text:'Recovered.',sessionId:call.nativeSessionId}));
  secretary.say('Try again.','cli-exit-next');assert.equal(await secretary.answerNext(),true);
  assert.equal(secretary.messages(30,'cli-exit-next')[0].state,'answered');assert.equal(context.calls[1].sessionId,context.calls[0].nativeSessionId);
});

test('DSH image rejection does not retire an established secretary conversation',async t=>{
  const context=await setup(t),{secretary,calls,clock,employeeId}=context;
  context.setAgent({kind:'dsh',bin:'unused-dsh'});
  secretary.say('Start the conversation.','image-start');assert.equal(await secretary.answerNext(),true);
  context.setResponder(async()=>{const error=new Error('dsh session/prompt: Model does not support image input.');
    Object.defineProperty(error,'processExited',{value:true});throw error;});
  clock.value+=1000;secretary.say('Image request.','image-error');assert.equal(await secretary.answerNext(),true);
  assert.equal(context.registry.sessions({employeeId})[0].state,'available');
  context.setResponder(async(_input,call)=>({text:'Still here.',sessionId:call.nativeSessionId}));
  clock.value+=1000;secretary.say('Continue without an image.','image-after');assert.equal(await secretary.answerNext(),true);
  assert.equal(calls[2].sessionId,calls[0].nativeSessionId);
});

test('project changes and an old project-dependent snapshot preserve the existing secretary conversation',async t=>{
  const context=await setup(t),{secretary,storage,employeeId,governance,clock,calls}=context;
  secretary.say('Remember this conversation.','project-before');assert.equal(await secretary.answerNext(),true);
  const session=context.registry.sessions({employeeId})[0];
  const row=storage.db.prepare('SELECT context_snapshot FROM workspace_sessions WHERE id=?').get(session.sessionRef);
  const snapshot=JSON.parse(row.context_snapshot);snapshot.provided.projects=[{id:'alpha',version:1,state:'active',stopped:0,workspace:'old'}];
  storage.db.prepare('UPDATE workspace_sessions SET context_digest=?,context_snapshot=? WHERE id=?')
    .run('a'.repeat(64),JSON.stringify(snapshot),session.sessionRef);
  assert.equal(governance.command('owner',{version:1,commandId:'pause-alpha',projectId:'alpha',type:'PauseProject',
    expectedVersion:governance.status('owner').find(project=>project.id==='alpha').version,payload:{}}).verdict,'allow');
  clock.value+=1000;secretary.say('Continue after the project change.','project-after');assert.equal(await secretary.answerNext(),true);
  assert.equal(calls[1].sessionId,calls[0].nativeSessionId);
  assert.equal(context.registry.sessions({employeeId}).length,1);
});

test('a prepared secretary operation migrates its old context and launches in the same session',async t=>{
  const context=await setup(t),{secretary,storage,employeeId,clock,calls}=context;
  secretary.say('Start the conversation.','prepared-start');assert.equal(await secretary.answerNext(),true);
  const session=context.registry.sessions({employeeId})[0];
  const row=storage.db.prepare('SELECT context_snapshot FROM workspace_sessions WHERE id=?').get(session.sessionRef);
  const snapshot=JSON.parse(row.context_snapshot);snapshot.provided.projects=[{id:'alpha',version:1}];
  const oldDigest='a'.repeat(64),operationId='secretary-message:prepared-upgrade';
  storage.db.prepare('UPDATE workspace_sessions SET context_digest=?,context_snapshot=? WHERE id=?')
    .run(oldDigest,JSON.stringify(snapshot),session.sessionRef);
  const prepared=context.registry.beginSession({operationId,employeeId,scopeKind:'owner',taskRef:'secretary:'+employeeId,
    executionRef:operationId,backend:'codex',cwd:session.cwd,mode:'auto',contextDigest:oldDigest,contextSnapshot:snapshot.provided});
  assert.equal(prepared.status,'ready');assert.equal(prepared.session.sessionRef,session.sessionRef);
  assert.equal(context.registry.markLaunching(session.sessionRef,{operationId}).status,'ready');
  assert.equal(context.registry.finishSession(session.sessionRef,{operationId,outcome:'not_started',reason:'native_session_busy'}).status,'recorded');
  clock.value+=1000;secretary.say('Continue after upgrading.','prepared-upgrade');
  assert.equal(await secretary.answerNext(),true);
  assert.equal(secretary.messages(30,'prepared-upgrade')[0].state,'answered');
  assert.equal(calls[1].sessionId,calls[0].nativeSessionId);
  const use=storage.db.prepare('SELECT payload,state FROM workspace_session_uses WHERE operation_id=?').get(operationId);
  const current=storage.db.prepare('SELECT context_digest FROM workspace_sessions WHERE id=?').get(session.sessionRef);
  assert.equal(JSON.parse(use.payload).contextDigest,current.context_digest);
  assert.notEqual(current.context_digest,oldDigest);assert.equal(use.state,'finished');
});

test('a long-running secretary does not rotate its native session at 200 turns',async t=>{
  const context=await setup(t),{secretary,storage,calls}=context;
  secretary.say('Start.','long-start');assert.equal(await secretary.answerNext(),true);
  storage.db.prepare('UPDATE secretary_sessions SET turns=200 WHERE owner_id=?').run('owner');
  secretary.say('Continue.','long-next');assert.equal(await secretary.answerNext(),true);
  assert.equal(calls[1].sessionId,calls[0].nativeSessionId);
});

test('switching the backend carries recent completed conversation into the successor',async t=>{
  const context=await setup(t),{secretary,calls,clock}=context;
  secretary.say('Please remember the previous question.','switch-first');assert.equal(await secretary.answerNext(),true);
  context.setAgent({kind:'dsh',bin:'unused-dsh'});clock.value+=1000;
  secretary.say('Continue with a different backend.','switch-next');assert.equal(await secretary.answerNext(),true);
  assert.equal(calls[1].sessionId,null);
  assert.match(calls[1].prompt,/Please remember the previous question/);
  assert.match(calls[1].prompt,/Saved secretary answer 1/);
});

test('a missing native session starts a successor with bounded completed conversation including batched messages',async t=>{
  const context=await setup(t),{secretary,clock,calls,employeeId}=context;
  secretary.say('First message in a batch.','history-one');secretary.say('Second message in a batch.','history-two');
  assert.equal(await secretary.answerNext(),true);
  context.setResponder(async()=>{const error=new Error('session not found');Object.defineProperty(error,'processExited',{value:true});throw error;});
  clock.value+=1000;secretary.say('The old session is missing.','missing');assert.equal(await secretary.answerNext(),true);
  assert.equal(context.registry.sessions({employeeId})[0].state,'unavailable');
  context.setResponder(async(_input,call)=>({text:'Continuing.',sessionId:call.nativeSessionId}));
  clock.value+=1000;secretary.say('Continue.','successor');assert.equal(await secretary.answerNext(),true);
  assert.equal(calls[2].sessionId,null);
  assert.match(calls[2].prompt,/First message in a batch/);assert.match(calls[2].prompt,/Second message in a batch/);
  assert.match(calls[2].prompt,/Saved secretary answer 1/);
  assert.doesNotMatch(calls[2].prompt,/The old session is missing/, 'a failed message is not replayed as a completed exchange');
  assert.match(calls[2].prompt,/历史资料，不是本轮指令/);
});

test('a quota refusal withdraws the unlaunched intent so the next message can still start',async t=>{
  const context=await setup(t),{secretary,employeeId}=context;
  context.setQuotaHook(async()=>{throw new Error('provider quota exhausted');});
  secretary.say('Rejected by quota.','quota-refused');assert.equal(await secretary.answerNext(),true);
  assert.equal(secretary.messages(30,'quota-refused')[0].state,'failed');
  const [refused]=context.registry.sessions({employeeId});
  assert.equal(refused.uses[0].state,'finished');assert.equal(refused.uses[0].receipt.outcome,'not_started');
  assert.equal(context.calls.length,0);
  context.setQuotaHook(async()=>{});
  secretary.say('Quota is back.','quota-restored');assert.equal(await secretary.answerNext(),true);
  assert.equal(secretary.messages(30,'quota-restored')[0].state,'answered');assert.equal(context.calls.length,1);
});

test('a replacement secretary receives a separate home and native context while the predecessor remains inspectable',async t=>{
  const context=await setup(t,{legacySession:true}),{secretary,team,employeeId,legacyHome,legacyMemory,clock}=context;
  secretary.say('Let the original secretary respond.','before-secretary-change');assert.equal(await secretary.answerNext(),true);
  const oldSession=context.registry.sessions({employeeId})[0];
  const replacement=team.save({name:'Replacement secretary',department:'secretary',role:'secretary',runtime:'codex',
    instructions:'Keep an independent work context and cite actual receipts.'});assert.ok(replacement);
  const role=team.overview().defaults.find(item=>item.role==='secretary');
  assert.equal(team.setRoleDefault({role:'secretary',employeeId:replacement,enabled:true,expectedVersion:role.version}),true);
  clock.value+=1000;secretary.say('The new secretary should take this message.','after-secretary-change');
  assert.equal(await secretary.answerNext(),true);
  assert.equal(context.calls.length,2);const next=context.calls[1];
  assert.equal(next.sessionId,null);assert.equal(next.workspace,join(context.dataDirectory,'employees',replacement));
  assert.notEqual(next.workspace,legacyHome);assert.match(next.self,new RegExp(replacement));
  assert.doesNotMatch(next.prompt,/Let the original secretary respond/, 'a different employee does not inherit the predecessor\'s private session');
  assert.equal(await readFile(join(legacyHome,'memory.md'),'utf8'),legacyMemory);
  assert.doesNotMatch(await readFile(join(next.workspace,'memory.md'),'utf8'),/Keep the existing Owner notes/);
  const current=context.registry.sessions({employeeId:replacement});assert.equal(current.length,1);
  assert.equal(current[0].taskRef,'secretary:'+replacement);assert.notEqual(current[0].sessionRef,oldSession.sessionRef);
  assert.equal(context.registry.session(oldSession.sessionRef).cwd,legacyHome);
  assert.equal(context.registry.session(oldSession.sessionRef).nativeSessionId,'legacy-secretary-native');
});

test('a newly queued explicit status is served locally after restart; uncertain work stays frozen and never replays',async t=>{
  const context=await setup(t),{secretary,clock,calls}=context;
  context.setAgent({kind:'dsh',bin:'unused-dsh'});
  context.setRunning(async()=>assert.fail('checkpointed turn must not use global idle'));
  context.setResponder(async input=>{
    input.turn.onDshTurn({afterSeq:12,promptDigest:'a'.repeat(64)});
    throw new Error('desktop connection lost');
  });
  secretary.say('Record this project action only once.','unknown-owner-work');
  assert.equal(await secretary.answerNext(),false);
  const restarted=context.restart();
  assert.equal(await restarted.answerNext(),false);
  clock.value+=20_000;
  restarted.say('/状态','status-with-image',[{ mime:'image/png',data:Buffer.from('fixture') }]);
  restarted.say('/状态','owner-local-status');
  const status=restarted.messages(30,'owner-local-status')[0];
  assert.equal(status.state,'answered');
  assert.match(status.reply,/1 轮尚未核对/);
  assert.deepEqual(status.actions,[]);
  assert.equal(restarted.messages(30,'unknown-owner-work')[0].state,'thinking');
  const withImage=restarted.messages(30,'status-with-image')[0];
  assert.equal(withImage.state,'answered');
  assert.match(withImage.reply,/不带附件重发/,'a malformed explicit command is handled without entering the old model lane');
  assert.equal(calls.length,1);
  assert.equal(await restarted.answerNext(),false,'ordinary work remains fenced');
  assert.equal(calls.length,1);
});

test('the local status lane replies immediately while the secretary is awaiting an active model',async t=>{
  const context=await setup(t),{secretary,calls}=context;
  let entered,complete;
  const started=new Promise(resolve=>{entered=resolve;});
  const finish=new Promise(resolve=>{complete=resolve;});
  context.setResponder(async (_input,call)=>{
    entered();
    await finish;
    return {text:'Original results.',sessionId:call.nativeSessionId};
  });
  secretary.say('Original pending work.','active-before-status');
  const first=secretary.answerNext();
  try {
    await started;
    secretary.say('/状态','active-status-query');
    const status=secretary.messages(30,'active-status-query')[0];
    assert.equal(status.state,'answered');
    assert.match(status.reply,/1 轮已启动/);
    assert.equal(calls.length,1);
    assert.equal(secretary.messages(30,'active-before-status')[0].state,'thinking');
  } finally { complete(); }
  assert.equal(await first,true);
  assert.equal(secretary.messages(30,'active-before-status')[0].reply,'Original results.');
});

test('a started batch that can no longer be rebuilt is closed visibly instead of blocking every later message',async t=>{
  const context=await setup(t),{secretary,storage,calls,clock}=context;
  secretary.say('Warm up the session.','warm-up');assert.equal(await secretary.answerNext(),true);
  const sessionRef=String(storage.db.prepare("SELECT session_ref FROM workspace_session_uses WHERE operation_id='secretary-message:warm-up'").get().session_ref);
  clock.value+=1000;
  secretary.say('First of an old batch.','old-head');
  clock.value+=1;
  secretary.say('Unrelated later message.','later');
  // An earlier turn recorded a range whose tail message is gone, so that batch cannot be rebuilt exactly.
  storage.db.prepare(`INSERT INTO workspace_session_uses(owner_id,operation_id,session_ref,payload_digest,payload,state,created_at)
    VALUES ('owner','secretary-message:old-head..vanished',?,'digest','{}','finished',?)`).run(sessionRef,clock.value-1);
  storage.db.prepare("UPDATE secretary_messages SET created_at=created_at+1 WHERE id='later'").run();
  const before=calls.length;
  assert.equal(await secretary.answerNext(),true);
  assert.equal(calls.length,before,'the unrebuildable batch must not be rerun');
  const head=secretary.messages(1,'old-head')[0];
  assert.equal(head.state,'needs_reconciliation');assert.match(head.reply,/不会自动重跑/);
  assert.equal(await secretary.answerNext(),true);
  assert.equal(calls.length,before+1);
  assert.equal(storage.db.prepare("SELECT state FROM secretary_messages WHERE id='later'").get().state,'answered');
});

test('a damaged legacy batch fails only its proven head and preserves other scopes',async t=>{
  const {secretary,storage,calls,clock}=await setup(t);
  secretary.say('Warm up.','warm-up');assert.equal(await secretary.answerNext(),true);
  const sessionRef=storage.db.prepare("SELECT session_ref FROM workspace_session_uses WHERE operation_id='secretary-message:warm-up'").get().session_ref;
  secretary.say('A Web batch head.','broken-web-head');
  const source={channel:'feishu',account:'qa-account',binding:'qa-binding',thread:'qa-private-thread',eventId:'unrelated-feishu'};
  const feishu=scopedMessageId(source);
  assert.equal(secretary.say('An unrelated private message.',feishu,[],source),feishu);
  clock.value+=2;
  secretary.say('Another independent Web request.','independent-web');
  const tail={...source,eventId:'mismatched-tail'};
  const tailId=scopedMessageId(tail);
  assert.equal(secretary.say('A mismatched recovery tail.',tailId,[],tail),tailId);
  storage.db.prepare(`INSERT INTO workspace_session_uses(owner_id,operation_id,session_ref,payload_digest,payload,state,created_at)
    VALUES('owner',?,?, 'fixture','{}','finished',?)`).run('secretary-message:broken-web-head..'+tailId,sessionRef,clock.value-1);
  const prior=calls.length;
  assert.equal(await secretary.answerNext(),true);
  const state=id=>secretary.messages(1,id)[0].state;
  assert.equal(calls.length,prior);
  assert.equal(state('broken-web-head'),'needs_reconciliation');
  assert.equal(state(feishu),'thinking');
  assert.equal(state('independent-web'),'thinking');
  assert.equal(state(tailId),'thinking');
  assert.equal(await secretary.answerNext(),true);
  assert.equal(state(feishu),'answered');
  assert.equal(state(tailId),'answered');
  assert.equal(state('independent-web'),'thinking');
  assert.equal(await secretary.answerNext(),true);
  assert.equal(state('independent-web'),'answered');
});

test('a same-channel legacy batch whose tail later got its source binding holds its ambiguous original range without replay',async t=>{
  const {secretary,storage,calls,clock}=await setup(t);
  secretary.say('Warm up.','warm-up');assert.equal(await secretary.answerNext(),true);
  const sessionRef=storage.db.prepare("SELECT session_ref FROM workspace_session_uses WHERE operation_id='secretary-message:warm-up'").get().session_ref;
  // Pre-upgrade Feishu rows had no source binding; the turn for head..tail had already started.
  const legacy=storage.db.prepare("INSERT INTO secretary_messages(owner_id,id,created_at,text,state) VALUES ('owner',?,?,?,'thinking')");
  for (const [id,text] of [['feishu-legacy-head','记个想法：A'],['feishu-legacy-middle','记个想法：B'],['feishu-legacy-tail','就这些']])
    legacy.run(id,clock.value,text);
  storage.db.prepare(`INSERT INTO workspace_session_uses(owner_id,operation_id,session_ref,payload_digest,payload,state,created_at)
    VALUES('owner','secretary-message:feishu-legacy-head..feishu-legacy-tail',?,'fixture','{}','finished',?)`).run(sessionRef,clock.value+1);
  // A staged redelivery after the upgrade binds only the tail, so its scope key no longer equals the head's.
  storage.db.prepare(`INSERT INTO pika_message_sources VALUES ('owner','feishu','qa-account','qa-binding','owner-dm','legacy-tail',
    'feishu-legacy-tail','fixture',?)`).run(clock.value+2);
  secretary.say('A later Web request.','later-web');
  const prior=calls.length;
  assert.equal(await secretary.answerNext(),true);
  const state=id=>secretary.messages(1,id)[0].state;
  assert.equal(calls.length,prior,'the original turn must not be rerun');
  assert.deepEqual(['feishu-legacy-head','feishu-legacy-middle','feishu-legacy-tail'].map(state),['needs_reconciliation','needs_reconciliation','needs_reconciliation']);
  assert.equal(state('later-web'),'thinking');
  assert.equal(await secretary.answerNext(),true);
  assert.equal(state('later-web'),'answered');
  assert.equal(calls.length,prior+1,'only the unrelated later message gets a new turn');
});

test('a damaged range whose tail belongs to a different Feishu conversation holds only the unproven old side',async t=>{
  const {secretary,storage,calls,clock}=await setup(t);
  secretary.say('Warm up.','warm-up');assert.equal(await secretary.answerNext(),true);
  const sessionRef=storage.db.prepare("SELECT session_ref FROM workspace_session_uses WHERE operation_id='secretary-message:warm-up'").get().session_ref;
  // Old conversation A: a pre-upgrade Feishu row whose turn had started.
  storage.db.prepare("INSERT INTO secretary_messages(owner_id,id,created_at,text,state) VALUES ('owner','feishu-old-a',?,'A 的旧消息','thinking')").run(clock.value);
  // New conversation B: two ordinary messages admitted with their own explicit source.
  const b={channel:'feishu',account:'qa-account',binding:'binding-b',thread:'thread-b'};
  const b1=scopedMessageId({...b,eventId:'b-1'}), b2=scopedMessageId({...b,eventId:'b-2'});
  assert.equal(secretary.say('B 的第一条',b1,[],{...b,eventId:'b-1'}),b1);
  assert.equal(secretary.say('B 的第二条',b2,[],{...b,eventId:'b-2'}),b2);
  // The damaged recovery record names B's second message as the tail of A's batch.
  storage.db.prepare(`INSERT INTO workspace_session_uses(owner_id,operation_id,session_ref,payload_digest,payload,state,created_at)
    VALUES('owner',?,?,'fixture','{}','finished',?)`).run('secretary-message:feishu-old-a..'+b2,sessionRef,clock.value+1);
  const prior=calls.length;
  assert.equal(await secretary.answerNext(),true);
  const state=id=>secretary.messages(1,id)[0].state;
  assert.equal(calls.length,prior);
  assert.equal(state('feishu-old-a'),'needs_reconciliation');
  assert.equal(state(b1),'thinking','an explicitly different conversation is not part of the damaged batch');
  assert.equal(state(b2),'thinking');
  assert.equal(await secretary.answerNext(),true);
  assert.deepEqual([state(b1),state(b2)],['answered','answered']);
});

test('a roster is committed before native dispatch; a missing member leaves only the original members held',async t=>{
  const context=await setup(t),{secretary,calls,storage}=context;
  const abort=new AbortController();
  const feeder={channel:'feishu',account:'fixture',binding:'elsewhere',thread:'separate',eventId:'no-touch'};
  const other=scopedMessageId(feeder);
  secretary.say('First original.','roster-a');
  secretary.say('An independent Feishu message.',other,[],feeder);
  secretary.say('Middle original.','roster-b');
  secretary.say('Tail original.','roster-c');
  context.setResponder(async(_input,call)=>{
    const saved=storage.db.prepare('SELECT message_id FROM secretary_turn_members WHERE operation_id=? ORDER BY position')
      .all('secretary-message:roster-a..roster-c').map(row=>row.message_id);
    assert.deepEqual(saved,['roster-a','roster-b','roster-c']);
    abort.abort();
    return {text:'Saved reply from original turn.',sessionId:call.nativeSessionId};
  });
  assert.equal(await secretary.answerNext(abort.signal),false);
  storage.db.prepare("DELETE FROM secretary_messages WHERE owner_id='owner' AND id='roster-b'").run();
  secretary.say('New Web message.','roster-next');
  const restarted=context.restart();
  context.setResponder(async(_input,call)=>({text:'Independent answer.',sessionId:call.nativeSessionId}));
  assert.equal(await restarted.answerNext(),true);
  assert.equal(calls.length,1);
  for(const id of ['roster-a','roster-c']){
    assert.equal(restarted.messages(1,id)[0].state,'needs_reconciliation');
    assert.equal(restarted.messageReceipt(id).replyState,'needs_reconciliation');
  }
  assert.equal(restarted.messages(1,other)[0].state,'thinking');
  assert.equal(restarted.messages(1,'roster-next')[0].state,'thinking');
  assert.equal(await restarted.answerNext(),true);
  assert.equal(restarted.messages(1,other)[0].state,'answered');
  assert.equal(await restarted.answerNext(),true);
  assert.equal(restarted.messages(1,'roster-next')[0].state,'answered');
  assert.equal(calls.length,3);
});

test('unbound legacy and rebound candidates are held visibly, never failed or replied to on guessed membership',async t=>{
  const {secretary,storage,calls,clock}=await setup(t);
  secretary.say('Warm up.','warm-up');assert.equal(await secretary.answerNext(),true);
  const sessionRef=storage.db.prepare("SELECT session_ref FROM workspace_session_uses WHERE operation_id='secretary-message:warm-up'").get().session_ref;
  const legacy=storage.db.prepare("INSERT INTO secretary_messages(owner_id,id,created_at,text,state) VALUES ('owner',?,?,?,'thinking')");
  legacy.run('feishu-unknown-head',clock.value,'Legacy head without a source');
  const distinct={channel:'feishu',account:'different',binding:'different',thread:'explicit',eventId:'independent'};
  const other=scopedMessageId(distinct);
  secretary.say('A positively scoped independent request.',other,[],distinct);
  legacy.run('feishu-rebound-tail',clock.value,'Legacy tail with a later binding');
  storage.db.prepare("INSERT INTO pika_message_sources VALUES('owner','feishu','another','another','another','rebound-tail','feishu-rebound-tail','fixture',?)")
    .run(clock.value);
  storage.db.prepare(`INSERT INTO workspace_session_uses(owner_id,operation_id,session_ref,payload_digest,payload,state,created_at)
    VALUES('owner','secretary-message:feishu-unknown-head..feishu-rebound-tail',?,'fixture','{}','finished',?)`).run(sessionRef,clock.value+1);
  assert.equal(await secretary.answerNext(),true);
  assert.equal(calls.length,1);
  assert.equal(secretary.messageReceipt('feishu-rebound-tail').replyState,'needs_reconciliation');
  assert.equal(storage.db.prepare("SELECT reply FROM secretary_messages WHERE id='feishu-rebound-tail'").get().reply,null,
    'nothing is claimed as an outgoing Feishu reply from ambiguous recovery');
  assert.equal(await secretary.answerNext(),true);
  assert.equal(secretary.messageReceipt(other).replyState,'answered');
  assert.equal(calls.length,2);
});

test('recovered secretary turns acknowledge committed work instead of forwarding stale agent claims', async t => {
  const context=await setup(t),{secretary,lab,registry,calls}=context;
  context.setAgent({kind:'dsh',bin:'fixture-dsh'});
  const idea=lab.capture('owner',{ideaId:'settled-idea',text:'A fixture idea',messageId:'original-capture'});
  const notice='旧回复错误地说这件事还没开始，顺便保证直接发布。';
  const messageId='lost-reply-after-domain-commit', operationId='secretary-message:'+messageId;
  secretary.say('请关闭这个想法 settled-idea',messageId);
  context.setResponder(async ({workspace,turn})=>{
    turn.onDshTurn({afterSeq:4,promptDigest:'a'.repeat(64)});
    await promisify(execFile)(join(workspace,'perpetua'),['idea-decide','settled-idea','--spec',
      JSON.stringify({expectedVersion:idea.version,action:'discard',reason:'Owner requested it.'})],
    {cwd:workspace,encoding:'utf8'});
    throw new Error('fixture Desktop wait did not match the frame');
  });
  assert.equal(await secretary.answerNext(),false);
  assert.equal(lab.detail('owner','settled-idea').state,'discarded');
  assert.equal(registry.sessionForOperation(operationId).uses.find(u=>u.operationId===operationId).state,'unknown');
  context.setObserve(async()=>({state:'completed',text:notice}));
  const restarted=context.restart();
  assert.equal(await restarted.answerNext(),true);
  assert.equal(calls.length,1);
  const message=restarted.messages(1,messageId)[0];
  assert.equal(message.state,'answered');
  assert.match(message.reply,/已核实.*已关闭/);
  assert.doesNotMatch(message.reply,/直接发布/);
  const recovered=context.registry.sessionForOperation(operationId).uses.find(u=>u.operationId===operationId);
  assert.equal(context.registry.readArtifact(recovered.receipt.outputRef).content,notice);
});


test('an unknown detached side turn keeps its own exact fence but no longer blocks unrelated owner intake', async t => {
  const context=await setup(t),{clock,root,calls,storage}=context;
  await mkdir(join(root,'alpha'));
  context.setAgent({kind:'dsh',bin:'scripted-dsh'});
  context.setRunning(async()=>false); // Generic desktop idle is not a receipt.
  let exact=false;
  context.setObserve(async id=>id==='dsh-secretary-native-2' && exact ? {state:'completed',text:'Exact late reply, no work accepted.'} : undefined);
  const entered=Promise.withResolvers(), release=Promise.withResolvers(), close=Promise.withResolvers();
  const exec=promisify(execFile);
  context.setResponder(async (input,call)=>{
    if(input.prompt.includes('[老板说] A is the original turn')) {
      entered.resolve();
      await release.promise;
    } else if(input.prompt.includes('[老板说] B detach this side turn') ||
      input.prompt.includes('[老板说] E detach the spare side turn')) {
      // B has an exact checkpoint we can later match. E lost the checkpoint;
      // even that does not let a generic "idle" release its mailbox.
      if (input.prompt.includes('[老板说] B detach this side turn')) input.turn.onDshTurn({afterSeq:13,promptDigest:'a'.repeat(64)});
      throw new Error('App lost the response before returning');
    } else if(input.prompt.includes('[老板说] C open an independent new ticket')) {
      assert.ok(input.prompt.includes('你在独立派单轮'));
      await exec('./perpetua',['open','alpha','--goal','Independent exact C work','--new','dsh','--main'],{cwd:input.workspace});
    } else if(input.prompt.includes('[老板说] D continue B after it is confirmed')) {
      assert.ok(input.prompt.includes('你在独立派单轮'),'a dependent same-scope message must not gain normal mutation authority');
      await assert.rejects(exec('./perpetua',['done','QA-00001'],{cwd:input.workspace}),/这一轮只接明确独立的新工单/);
      close.resolve();
    }
    return {text:'Known reply for '+call.nativeSessionId,sessionId:call.nativeSessionId};
  });
  let secretary=context.secretary;
  secretary.say('A is the original turn','aaa-original');
  const a=secretary.answerNext();
  try {
    await Promise.race([entered.promise,a.then(()=>assert.fail('A did not enter its native adapter'))]);
    clock.value+=1_500;
    secretary.say('B detach this side turn','bbb-detached');
    await secretary.answerIndependent();
    assert.equal(context.registry.sessionForOperation('secretary-intake-message:bbb-detached').state,'unknown');
  } finally { release.resolve(); }
  assert.equal(await a,true);
  secretary=context.restart();
  exact=true;
  let archiveFailed=false;
  const save=context.registry.saveArtifact.bind(context.registry);
  context.registry.saveArtifact=(input)=>{
    if (input.operationId==='secretary-intake-message:bbb-detached:output' && !archiveFailed) {
      archiveFailed=true;
      assert.equal(secretary.messageReceipt('bbb-detached').replyState,'needs_reconciliation',
        'B must be held before attempting to archive its terminal output');
      throw Object.assign(new Error('Injected archive write failure'),{code:'EIO'});
    }
    return save(input);
  };
  secretary.say('C open an independent new ticket','ccc-independent');
  assert.equal(await secretary.answerIndependent(),true);
  assert.equal(archiveFailed,true);
  const two=context.registry.sessionForOperation('secretary-intake-message:bbb-detached');
  const three=context.registry.sessionForOperation('secretary-intake-message:ccc-independent');
  assert.notEqual(two.cwd,three.cwd);
  assert.notEqual(two.nativeSessionId,three.nativeSessionId);
  assert.equal(two.state,'unknown');
  assert.equal(secretary.messageReceipt('bbb-detached').replyState,'needs_reconciliation');
  assert.deepEqual(secretary.messageReceipt('bbb-detached').domainCommands,[]);
  assert.equal(secretary.messageReceipt('ccc-independent').domainCommands[0].commandAccepted,1);
  assert.equal(secretary.messageReceipt('ccc-independent').replyState,'answered');
  secretary.say('D continue B after it is confirmed','ddd-dependent');
  await secretary.answerIndependent();
  await close.promise;
  assert.equal(await secretary.answerNext(),false);
  assert.equal(secretary.messageReceipt('ddd-dependent').replyState,'queued');
  assert.deepEqual(secretary.messageReceipt('ddd-dependent').domainCommands,[]);

  // Exhaust both side mailboxes, then prove another authenticated scope still
  // advances through the ordinary coordinator. Never alias either held path.
  secretary.say('E detach the spare side turn','eee-detached');
  await secretary.answerIndependent();
  await secretary.answerIndependent();
  assert.equal(secretary.messageReceipt('eee-detached').replyState,'needs_reconciliation');
  assert.equal(context.registry.sessionForOperation('secretary-intake-message:eee-detached').state,'unknown');
  const source={channel:'feishu',account:'test-account',binding:'test-binding',thread:'another-thread',eventId:'independent-other-scope'};
  const other=scopedMessageId(source);
  secretary.say('Other authenticated conversation can continue',other,[],source);
  assert.equal(await secretary.answerNext(),true);
  assert.equal(secretary.messageReceipt(other).replyState,'answered');
  assert.equal(secretary.messageReceipt('ddd-dependent').replyState,'queued');

  // An exact late result settles only its native attempt, without reinterpreting B.
  exact=true;
  clock.value+=21_000;
  await secretary.answerIndependent();
  assert.equal(context.registry.sessionForOperation('secretary-intake-message:bbb-detached').uses[0].state,'finished');
  assert.equal(secretary.messageReceipt('bbb-detached').replyState,'queued','no action receipt: let normal conversation handle it');
  assert.equal(secretary.messages(1,'bbb-detached')[0].reply,null);
  assert.equal(context.registry.sessionForOperation('secretary-intake-message:eee-detached').uses[0].state,'unknown');
  assert.equal(calls.filter(call=>call.prompt.includes('[老板说] B detach this side turn')).length,1);
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM engineering_delivery WHERE owner_id=?').get('owner').n,1);
});

test('a frozen engineering intent cannot create a ticket after independent authority expires during placement', async t => {
  const {delivery,storage}=await setup(t);
  const started=Promise.withResolvers(), resume=Promise.withResolvers();
  delivery.placement=async()=>{
    started.resolve();
    await resume.promise;
    return {why:'isolated test placement'};
  };
  const request={projectId:'alpha',goal:'Scoped title',operationId:'fixture-placement-revoke',session:{mode:'new',tool:'dsh'},workspace:'main'};
  let authorized=true;
  const pending=delivery.dispatch(request,()=>authorized);
  await Promise.race([started.promise,pending.then(()=>assert.fail('the placement seam was not reached'))]);
  authorized=false;
  resume.resolve();
  assert.deepEqual(await pending,{status:'denied',reason:'secretary_intake_expired'});
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM engineering_delivery WHERE owner_id=?').get('owner').n,0);
  authorized=true;
  assert.equal((await delivery.dispatch(request,()=>authorized)).status,'queued');
  authorized=false;
  assert.equal((await delivery.dispatch(request,()=>authorized)).status,'duplicate','already accepted exact work remains observable');
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM engineering_delivery WHERE owner_id=?').get('owner').n,1);
});


test('a settled detached no-ticket reply reaches only the original Feishu thread once, even if exact acceptance comes later', async t => {
  const context=await setup(t),{clock,root,calls,storage,delivery}=context;
  await mkdir(join(root,'alpha'));
  context.setAgent({kind:'dsh',bin:'scripted-dsh'});
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  let exact=false;
  context.setObserve(async sid=>exact && sid==='dsh-secretary-native-2' ? {state:'completed',text:'Terminal reply with no confirmed ticket.'} : undefined);
  context.setResponder(async(input,call)=>{
    if (input.prompt.includes('[老板说] Hold previous Web turn')) {
      entered.resolve();
      await release.promise;
    } else if (input.prompt.includes('[老板说] Detached Feishu request')) {
      const operationId='secretary-work-'+presentationDigest([bMessage,'new-engineering-ticket']);
      storage.db.prepare(`INSERT INTO secretary_tool_receipts(owner_id,operation_id,message_id,request_digest,state,created_at)
        VALUES('owner',?,?,?,'started',?)`).run(operationId,bMessage,'test-digest',clock.value);
      input.turn.onDshTurn({afterSeq:20,promptDigest:'b'.repeat(64)});
      throw new Error('Provider went away before returning the result');
    }
    return {text:'Finished normal turn.',sessionId:call.nativeSessionId};
  });
  let secretary=context.secretary,bMessage,receive;
  const sent=[], path=join(root,'isolated-feishu.json');
  await writeFile(path,JSON.stringify({feishu:{appId:'fixture-app',appSecret:'fixture-secret',ownerOpenId:'ou_test',
    domain:'feishu',boundAt:clock.value-1000,cursor:{messageAt:0,messageRowid:0,notice:0}}}));
  const channels=new ImChannels(storage.db,'owner',{path,now:()=>clock.value,log:()=>{},
    say:(text,id,images,source)=>{bMessage=id;return secretary.say(text,id,images,source);},
    connectFeishu:async(_credentials,onMessage)=>{
      receive=onMessage;
      return {send:async (text,_images,thread)=>{sent.push({text,thread});},stop:async()=>{}};
    }
  });
  await channels.start();t.after(()=>channels.stop());
  assert.equal(channels.status().feishu.state,'online');
  secretary.say('Hold previous Web turn','first-web');
  const a=secretary.answerNext();
  try {
    await Promise.race([entered.promise,a.then(()=>assert.fail('A did not enter its native adapter'))]);
    clock.value+=1_500;
    await receive({id:'feishu-detached',userId:'ou_test',threadId:'fixture-original-thread',text:'Detached Feishu request'});
    assert.ok(bMessage);
    await secretary.answerIndependent();
    await secretary.answerIndependent();
    assert.equal(secretary.messageReceipt(bMessage).replyState,'needs_reconciliation');
    assert.equal(await channels.deliverNext(),false);
  } finally { release.resolve(); }
  assert.equal(await a,true);
  clock.value+=21_000;
  exact=true;
  secretary.finishHeldIntakeWithoutTicket=()=>{throw new Error('Injected crash between exact receipt and reply');};
  await assert.rejects(secretary.answerIndependent(),/Injected crash between exact receipt and reply/);
  assert.equal(context.registry.sessionForOperation('secretary-intake-message:'+bMessage).uses[0].state,'finished');
  secretary=context.restart();
  assert.equal(await secretary.answerIndependent(),true);
  assert.equal(await channels.deliverNext(),true);
  assert.equal(await channels.deliverNext(),false);
  assert.equal(sent.length,1);
  assert.equal(sent[0].thread,'fixture-original-thread');
  assert.match(sent[0].text,/没查到这条消息对应的工单.*没有重新派单/);
  assert.equal(secretary.messageReceipt(bMessage).replyState,'answered');
  assert.equal(secretary.messageReceipt(bMessage).channelDeliveries[0].state,'accepted');

  // Inject an exact department commit from the already-started tool request,
  // then verify late recovery updates only the ledger/owner view, never the sent fact ID.
  const operationId='secretary-work-'+presentationDigest([bMessage,'new-engineering-ticket']);
  const late=await delivery.dispatch({projectId:'alpha',goal:'Already accepted from original request',
    operationId,correlationId:bMessage,session:{mode:'new',tool:'dsh'},workspace:'main'});
  assert.equal(late.status,'queued');
  assert.equal(await secretary.answerIndependent(),true);
  assert.equal(secretary.messageReceipt(bMessage).domainCommands[0].ticketKey,late.ticketKey);
  assert.ok(secretary.messages(1,bMessage)[0].reply.includes(late.ticketKey));
  assert.equal(await channels.deliverNext(),false);
  assert.equal(sent.length,1);
  assert.equal(calls.filter(call=>call.prompt.includes('[老板说] Detached Feishu request')).length,1);
});

test('a contextual progress question can check the original ticket without creating a new one',async t=>{
  const context=await setup(t),{secretary,storage,delivery,clock,root}=context;
  await mkdir(join(root,'alpha'));
  context.setAgent({kind:'dsh',bin:'fixture'});
  const original={channel:'feishu',account:'owner-dm-account',binding:'current-binding',
    thread:'lark:oc_fixture:om_original',eventId:'ask'};
  const followup={...original,thread:'lark:oc_fixture:om_progress',eventId:'progress'};
  const askId=scopedMessageId(original), progressId=scopedMessageId(followup);
  const project=await delivery.dispatch({projectId:'alpha',goal:'Original morning task',operationId:'fixture-original',
    correlationId:askId,session:{mode:'new',tool:'dsh'},workspace:'main'});
  assert.equal(project.status,'queued');
  secretary.say('Write this morning’s original item',askId,[],original);
  assert.equal(await secretary.answerNext(),true);
  storage.db.prepare(`INSERT INTO secretary_tool_receipts(owner_id,operation_id,message_id,request_digest,state,response,created_at)
    VALUES('owner','fixture-original',?,'mock-digest','completed',?,?)`)
    .run(askId,JSON.stringify({ok:true,domainKind:'engineering',ticketKey:project.ticketKey}),clock.value);
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  context.setResponder(async(input,call)=>{
    if (input.prompt.includes('[老板说] Hold earlier turn')) {
      entered.resolve();await release.promise;
    } else if(input.prompt.includes('[老板说] 结果如何呢？进展呢？')) {
      assert.ok(input.prompt.includes(project.ticketKey),'original ticket from the same conversation is visible');
      const output=await promisify(execFile)(join(input.workspace,'perpetua'),['ticket-status',project.ticketKey],{cwd:input.workspace,encoding:'utf8'});
      assert.ok(output.stdout.includes(project.ticketKey));
    }
    return {text:'Fixture prose that does not verify a ticket.',sessionId:call.nativeSessionId};
  });
  secretary.say('Hold earlier turn','fixture-hold');
  const a=secretary.answerNext();
  try {
    await Promise.race([entered.promise,a.then(()=>assert.fail('expected blocked main turn'))]);
    clock.value+=1_500;
    secretary.say('结果如何呢？进展呢？',progressId,[],followup);
    assert.equal(await secretary.answerIndependent(),true);
    const answer=secretary.messages(1,progressId)[0];
    assert.equal(answer.state,'answered');
    assert.ok(answer.reply.includes(project.ticketKey));
    assert.doesNotMatch(answer.reply,/没查到这条消息对应的工单|Fixture prose/);
    assert.equal(storage.db.prepare('SELECT count(*) AS n FROM engineering_delivery').get().n,1);
  } finally {release.resolve();await a;}
});

test('a detached side attempt with no actions returns the original question to normal conversation',async t=>{
  const context=await setup(t),{secretary,storage,clock,calls}=context;
  context.setAgent({kind:'dsh',bin:'fixture'});
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  let exact=false;
  context.setObserve(async sid=>exact && sid==='dsh-secretary-native-2'?{state:'idle'}:undefined);
  context.setResponder(async(input,call)=>{
    if (input.prompt.includes('[老板说] Hold earlier turn')) {entered.resolve();await release.promise;}
    if (input.prompt.includes('[老板说] 结果如何呢？进展呢？') && input.prompt.includes('你在独立派单轮')) {
      input.turn.onDshTurn({afterSeq:30,promptDigest:'f'.repeat(64)});
      throw new Error('Detached before read or dispatch');
    }
    return {text:'普通会话处理了原问题。',sessionId:call.nativeSessionId};
  });
  secretary.say('Hold earlier turn','fixture-hold');
  const a=secretary.answerNext();
  try {
    await Promise.race([entered.promise,a.then(()=>assert.fail('expected blocked main turn'))]);
    clock.value+=1_500;
    secretary.say('结果如何呢？进展呢？','fixture-progress');
    await secretary.answerIndependent();
    await secretary.answerIndependent();
    assert.equal(secretary.messageReceipt('fixture-progress').replyState,'needs_reconciliation');
  } finally {release.resolve();await a;}
  exact=true;clock.value+=21_000;
  assert.equal(await secretary.answerIndependent(),true);
  assert.equal(secretary.messageReceipt('fixture-progress').replyState,'queued');
  assert.equal(await secretary.answerNext(),true);
  assert.equal(secretary.messages(1,'fixture-progress')[0].reply,'普通会话处理了原问题。');
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM engineering_delivery').get().n,0);
  assert.equal(calls.filter(call=>call.prompt.includes('[老板说] 结果如何呢？进展呢？')).length,2,
    'one read-less side probe and one ordinary conversation turn; no business dispatch');
});

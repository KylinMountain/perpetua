import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { EngineeringDelivery } from '../dist/business/engineering/engineering-delivery.js';
import { Operations } from '../dist/business/editorial/operations.js';
import { IdeaExploration } from '../dist/business/lab/idea-exploration.js';
import { Governance } from '../dist/core/governance.js';
import { EmployeeTeam } from '../dist/core/employee-team.js';
import { SecretaryAgent } from '../dist/core/secretary-agent.js';
import { Storage } from '../dist/core/storage.js';
import { PikaDelegationStore } from '../dist/core/pika-delegation.js';

const run = promisify(execFile);
async function setup(t) {
  const root=await mkdtemp(join(tmpdir(),'perpetua-pika-delegations-'));
  const path=join(root,'employee.sqlite');
  let storage=await Storage.open(path), g, delivery, operations, lab;
  t.after(async()=>{storage.close();await rm(root,{recursive:true,force:true});});
  let serial=0,now=Date.now(), script, calls=0, wakes=0, dispatchOverride;
  function init() {
    g=new Governance(storage,{now:()=>now});
    delivery=new EngineeringDelivery(storage.db,g,'owner',()=>undefined,undefined,undefined,()=>now);
    operations=new Operations(storage.db,g,'owner',{now:()=>now});
    lab=new IdeaExploration(storage.db,g,{now:()=>now});
    new EmployeeTeam(storage.db,'owner',()=>now).initializeDefaults();
    return new SecretaryAgent(storage.db,g,'owner',{now:()=>now,workspace:root,delivery,operations,exploration:lab,
      dispatch: input=>dispatchOverride ? dispatchOverride(input,delivery) : delivery.dispatch(input),
      wakeWork:()=>wakes++, agent:()=>({ kind:'codex',bin:'scripted' }),
      turn:async()=>{calls++;if(script) await script();return {text:'这份测试文案故意说：全都干完了。',sessionId:'fixture'};},
    });
  }
  const agent=init();
  const command=(projectId,type,payload)=>{
    const p=g.status('owner').find(row=>row.id===projectId);
    const result=g.command('owner',{version:1,commandId:'setup-'+(++serial),projectId,type,payload,
      ...(p?{expectedVersion:p.version}:{})});
    assert.equal(result.verdict,'allow',result.reason);
  };
  for (const [projectId,department] of [['engineering','engineering'],['content','operations'],['lab','lab']]) {
    command(projectId,'CreateProject',{title:projectId,workspace:root});
    command(projectId,'ActivateCharter',{purpose:'Finite authorized QA',reportIntervalMs:60_000});
    command(projectId,'SetBudget',{units:25});
    command(projectId,'RecordProjectDirective',{kind:'handover',payload:{department}});
  }
  lab.configure('owner',{projectId:'lab',weeklyUnits:20});
  lab.capture('owner',{ideaId:'idea-one',text:'用于验证研究派单'});
  const issue=async args=>{
    try { const {stdout}=await run(join(root,'perpetua'),args,{encoding:'utf8',cwd:root,timeout:15_000});return {code:0,out:stdout}; }
    catch(error){return {code:error.code,out:error.stderr ?? ''};}
  };
  return {agent, get lab(){return lab;}, get db(){return storage.db;}, now:()=>now, get calls(){return calls;}, get wakes(){return wakes;},
    script:fn=>{script=fn;}, command, setDispatch:fn=>{dispatchOverride=fn;}, advance:()=>{now+=61_000;},
    restart:async()=>{storage.close();storage=await Storage.open(path);return init();},
    admitEngineering:input=>delivery.dispatch(input), admitDraft:input=>operations.startDraftFromLinks(input),
    issue, delegate:(commands,pendingQuestions=[])=>issue(['delegate','--spec',JSON.stringify({commands,pendingQuestions})]),
  };
}
const engineering=(goal,after)=>({args:['open','engineering','--goal',goal,'--new','--main'],label:goal,...(after ? {after} : {})});
const draft=(title,after)=>({args:['collect','--write','--project','content','--title',title,'--note','材料由老板口述，不对外发布。'],
  label:title,...(after ? {after} : {})});
const count=(db,table)=>db.prepare('SELECT count(*) n FROM '+table).get().n;
const turn=(db,id)=>String(db.prepare('SELECT operation_id FROM secretary_turn_members WHERE owner_id=? AND message_id=?').get('owner',id).operation_id);

test('same owner utterance registers two engineering tickets and a draft before any domain admission; restart preserves exact identities',async t=>{
  const fx=await setup(t);
  const id=fx.agent.say('项目的两件事分开做。另外这个角度出一篇稿；那个待商量。','owner-bundle');
  const commands=[engineering('补项目报告'),engineering('补集成测试'),draft('持久运行')];
  const broke=new AbortController();
  fx.script(async()=>{
    const first=await fx.delegate(commands,['另一个主题要不要单独写？']);
    assert.equal(first.code,0,first.out);
    assert.match(first.out,/清单已登记/);
    assert.match(first.out,/工单尚未确认/);
    assert.equal(count(fx.db,'pika_delegation_commands'),3);
    assert.equal(count(fx.db,'engineering_delivery'),0,'the tool waits only for the local bundle commit');
    const replay=await fx.delegate(commands,['另一个主题要不要单独写？']);
    assert.deepEqual(replay,first);
    assert.notEqual((await fx.delegate([engineering('别的事')])).code,0);
    assert.notEqual((await fx.issue(engineering('绕开清单的直接开单').args)).code,0);
    // Persist first admission, then simulate loss of its tool acknowledgment before process restart.
    const roster=turn(fx.db,id);
    const firstRow=new PikaDelegationStore(fx.db,'owner').list(roster)[0];
    assert.equal(await fx.agent.dispatchNextDelegation(),true);
    fx.db.prepare("UPDATE secretary_tool_receipts SET state='started',response=?,completed_at=NULL WHERE operation_id=?")
      .run(firstRow.response,firstRow.operation_id);
    broke.abort();
  });
  assert.equal(await fx.agent.answerNext(broke.signal),false);
  assert.equal(fx.wakes>0,true);
  assert.equal(fx.agent.messages(10,id)[0].state,'answered');
  const reply=fx.agent.messages(10,id)[0].reply;
  assert.match(reply,/工单尚未确认/);
  assert.match(reply,/待你确认：另一个主题要不要单独写/);
  assert.doesNotMatch(reply,/全都干完/);
  assert.equal(count(fx.db,'engineering_delivery'),1);
  let restarted=await fx.restart();
  assert.equal(await restarted.dispatchNextDelegation(),true,'recover committed original ticket first');
  assert.equal(await restarted.dispatchNextDelegation(),true,'admit the second exact frozen request');
  assert.equal(await restarted.dispatchNextDelegation(),true,'admit the draft');
  assert.equal(await restarted.dispatchNextDelegation(),false);
  assert.equal(await restarted.answerNext(),false,'one durable logical reply without re-running the model');
  assert.equal(fx.calls,1);
  assert.equal(count(fx.db,'engineering_delivery'),2);
  assert.equal(count(fx.db,'operations_owner_briefs'),1);
  assert.equal(count(fx.db,'pika_delegation_commands'),3);
  assert.equal(count(fx.db,'secretary_tool_receipts'),3);
  assert.equal(restarted.messages(10,id)[0].reply,reply,'do not overwrite or re-send an already committed acknowledgment');
  const accepted=restarted.messageReceipt(id).delegation.commands;
  assert.deepEqual(accepted.map(command=>command.state),['accepted','accepted','accepted']);
  assert.equal(new Set(accepted.map(command=>command.ticketKey)).size,3);
  restarted=await fx.restart();
  assert.equal(await restarted.answerNext(),false);
  assert.equal(await restarted.dispatchNextDelegation(),false);
  assert.equal(restarted.messages(10,id)[0].reply,reply);
});

test('a malformed later item commits no earlier command; a revoked exact dependency does not block independent work',async t=>{
  const fx=await setup(t);
  const id=fx.agent.say('先做研发，研发只有获准才交运营，另外启动这一项实验室研究。','revalidation');
  const research={args:['research','idea-one','--spec',JSON.stringify({projectId:'lab',
    expectedVersion:fx.lab.detail('owner','idea-one').version,question:'用户能否复查材料？',criteria:'分离事实和推断并列出证据。',
    maxUnits:1,maxAttempts:1})],label:'核实材料'};
  fx.script(async()=>{
    const malformed=await fx.delegate([engineering('先登记吗'),{...draft('坏参数'),after:3}]);
    assert.notEqual(malformed.code,0);
    assert.equal(count(fx.db,'pika_delegation_commands'),0);
    assert.equal(count(fx.db,'secretary_tool_receipts'),0);
    assert.equal(count(fx.db,'engineering_delivery'),0);
    assert.equal((await fx.delegate([engineering('复核导出'),draft('后置稿件',1),research])).code,0);
    assert.equal(count(fx.db,'pika_delegation_commands'),3);
  });
  await fx.agent.answerNext();
  fx.command('engineering','PauseProject',{});
  const restart=await fx.restart();
  assert.equal(await restart.dispatchNextDelegation(),true,'frozen project stopped qualifying; store refusal');
  assert.equal(await restart.dispatchNextDelegation(),true,'a failed prerequisite does not launch this draft');
  assert.equal(await restart.dispatchNextDelegation(),true,'separate research is not blocked');
  assert.equal(await restart.dispatchNextDelegation(),false);
  assert.equal(count(fx.db,'engineering_delivery'),0);
  assert.equal(count(fx.db,'operations_owner_briefs'),0);
  assert.equal(count(fx.db,'idea_explorations'),1);
  const rows=new PikaDelegationStore(fx.db,'owner').list(turn(fx.db,id)).map(row=>JSON.parse(row.response));
  assert.deepEqual(rows.map(row=>row.ok),[false,false,true]);
  assert.match(rows[1].output,/前置事项未办成/);
});

test('an admitted bundle does not wait for an engineer placement or an observed ticket acknowledgment',async t=>{
  const fx=await setup(t);
  const id=fx.agent.say('开一张活并记录待讲清楚的事。','placement-pending');
  let allowModelReturn, toolRegistered;
  const registered=new Promise(resolve=>{toolRegistered=resolve;});
  fx.script(async()=>{
    assert.equal((await fx.delegate([engineering('等位置')],['剩余的等澄清'])).code,0);
    await new Promise(resolve=>{allowModelReturn=resolve;toolRegistered();});
  });
  const model=fx.agent.answerNext();
  await registered;
  assert.equal(fx.agent.messages(10,id)[0].state,'answered','the original reply is externally readable while the model is still blocked');
  let release;
  fx.setDispatch(async(input,delivery)=>{await new Promise(resolve=>{release=resolve;});return delivery.dispatch(input);});
  const handling=fx.agent.dispatchNextDelegation();
  assert.equal(await fx.agent.dispatchNextDelegation(),false,'only one local admission starts for a frozen command');
  assert.match(fx.agent.messages(10,id)[0].reply,/尚未确认/);
  assert.equal(count(fx.db,'engineering_delivery'),0);
  release();
  assert.equal(await handling,true);
  assert.equal(count(fx.db,'engineering_delivery'),1);
  allowModelReturn();
  await model;
  assert.match(fx.agent.messages(10,id)[0].reply,/尚未确认/,'late model reply cannot replace the original acknowledgment');
});

test('a batched turn cannot act on a guessed or cross-thread message; source names survive per-command receipts',async t=>{
  const fx=await setup(t);
  const first=fx.agent.say('请补研发报告','work-source');
  const second=fx.agent.say('也写稿，发我过目','draft-source');
  const other=fx.agent.say('不能卷进来','ignored',[],{
    channel:'feishu',account:'different-owner-binding',binding:'other',thread:'other',eventId:'other',
  });
  fx.script(async()=>{
    assert.notEqual(first,second);
    const missing=await fx.delegate([engineering('研发报告'),draft('稿件')]);
    assert.notEqual(missing.code,0);
    const crossThread=await fx.delegate([{...engineering('研发报告'),sourceMessageId:first},
      {...draft('稿件'),sourceMessageId:other}]);
    assert.notEqual(crossThread.code,0);
    assert.equal(count(fx.db,'pika_delegation_commands'),0);
    const admitted=await fx.delegate([{...engineering('研发报告'),sourceMessageId:first},
      {...draft('稿件'),sourceMessageId:second}]);
    assert.equal(admitted.code,0,admitted.out);
  });
  await fx.agent.answerNext();
  assert.equal(await fx.agent.dispatchNextDelegation(),true);
  assert.equal(await fx.agent.dispatchNextDelegation(),true);
  const rows=new PikaDelegationStore(fx.db,'owner').list(turn(fx.db,first));
  assert.deepEqual(rows.map(row=>row.message_id),[first,second]);
  assert.deepEqual(rows.map(row=>row.state),['completed','completed']);
});

test('an unconfirmed admission backs off without hiding other work or claiming failure',async t=>{
  const fx=await setup(t);
  const id=fx.agent.say('开两张互不相干的工单。','unknown-one');
  const tasks=[engineering('等不到位置回执'),engineering('独立工单')];
  fx.script(async()=>{assert.equal((await fx.delegate(tasks)).code,0);});
  await fx.agent.answerNext();
  fx.setDispatch((input,delivery)=>{
    if (input.goal===tasks[0].label) throw new Error('local admission did not return');
    return delivery.dispatch(input);
  });
  assert.equal(await fx.agent.dispatchNextDelegation(),true,'deferring the first row does not stop the observer');
  assert.equal(await fx.agent.dispatchNextDelegation(),true);
  assert.equal(await fx.agent.dispatchNextDelegation(),false);
  for(let i=0;i<5;i++) {
    fx.advance();
    assert.equal(await fx.agent.dispatchNextDelegation(),true);
  }
  fx.advance();
  assert.equal(await fx.agent.dispatchNextDelegation(),false,'automatic admission checks are bounded');
  assert.equal(count(fx.db,'engineering_delivery'),1);
  assert.deepEqual(fx.agent.messageReceipt(id).delegation.commands.map(command=>command.state),['needs_reconciliation','accepted']);
});

test('a capped admission accepts only its exact late receipt after restart and releases its dependent without redispatch',async t=>{
  const fx=await setup(t);
  const id=fx.agent.say('开三项：A先登记再开B，C独立。','late-delegation');
  const tasks=[engineering('A要核对'),draft('B等到A',1),engineering('C独立')];
  fx.script(async()=>{assert.equal((await fx.delegate(tasks)).code,0);});
  await fx.agent.answerNext();
  const acknowledgment=fx.agent.messages(1,id)[0].reply;
  let called=0;
  fx.setDispatch((input,delivery)=>{
    if (input.goal===tasks[0].label) { called++; throw new Error('admission did not return'); }
    return delivery.dispatch(input);
  });
  assert.equal(await fx.agent.dispatchNextDelegation(),true);
  assert.equal(await fx.agent.dispatchNextDelegation(),true);
  for (let n=0;n<5;n++) {
    fx.advance();
    assert.equal(await fx.agent.dispatchNextDelegation(),true);
  }
  const roster=turn(fx.db,id);
  const a=new PikaDelegationStore(fx.db,'owner').list(roster)[0];
  assert.equal(a.checks,6);
  assert.equal(a.next_check_at,null);
  const frozen=JSON.parse(a.response).input;
  // First materialize an adjacent operation with the same goal. It is not evidence for A.
  const distractor=await fx.admitEngineering({...frozen,operationId:'unrelated-late-delegation'});
  assert.equal(distractor.status,'queued');
  fx.advance();
  let restarted=await fx.restart();
  assert.equal(await restarted.dispatchNextDelegation(),false);
  assert.equal(called,6,'dormant evidence check never performs another admission');
  assert.equal(restarted.messageReceipt(id).delegation.commands[0].state,'needs_reconciliation');
  const beforeBoth=restarted.messageReceipt(id).delegation.commands;
  // Create exact canonical evidence with the real engineering handler, then simulate three
  // mismatches independently. These fixture-only updates must never unlock B.
  const late=await fx.admitEngineering(frozen);
  assert.equal(late.status,'queued');
  const snapshot=fx.db.prepare("SELECT request_digest,correlation_id FROM engineering_delivery WHERE owner_id='owner' AND operation_id=?").get(a.operation_id);
  const proof=fx.db.prepare("UPDATE engineering_delivery SET request_digest=?,correlation_id=? WHERE owner_id='owner' AND operation_id=?");
  const wrongVersionDigest=createHash('sha256').update(JSON.stringify({...frozen,expectedProjectVersion:frozen.expectedProjectVersion+1})).digest('hex');
  proof.run(wrongVersionDigest,snapshot.correlation_id,a.operation_id);
  assert.equal(await restarted.dispatchNextDelegation(),false,'wrong frozen payload/digest is not proof');
  proof.run(snapshot.request_digest,'another-source-message',a.operation_id);
  assert.equal(await restarted.dispatchNextDelegation(),false,'wrong source message is not proof');
  proof.run(snapshot.request_digest,snapshot.correlation_id,a.operation_id);
  fx.db.prepare("UPDATE pika_message_sources SET thread='unrelated' WHERE owner_id='owner' AND message_id=?").run(id);
  assert.equal(await restarted.dispatchNextDelegation(),false,'a rebound source is not proof');
  fx.db.prepare("UPDATE pika_message_sources SET thread='owner' WHERE owner_id='owner' AND message_id=?").run(id);

  restarted=await fx.restart();
  assert.equal(await restarted.dispatchNextDelegation(),true,'adopt exact durable A without another dispatch');
  assert.equal(beforeBoth[1].state,'waiting_for_prerequisite');
  assert.equal(beforeBoth[1].prerequisiteState,'needs_reconciliation');
  assert.equal(beforeBoth[2].state,'accepted');
  assert.equal(called,6);
  const accepted=restarted.messageReceipt(id).delegation.commands;
  assert.equal(accepted[0].state,'accepted');
  assert.equal(accepted[0].ticketKey,late.ticketKey);
  assert.equal(accepted[1].state,'registered','B now eligible, not yet admitted');
  assert.equal(accepted[0].operationId,a.operation_id);
  assert.equal(await restarted.dispatchNextDelegation(),true,'B can now admit once');
  assert.equal(await restarted.dispatchNextDelegation(),false);
  assert.equal(count(fx.db,'operations_owner_briefs'),1);
  assert.equal(count(fx.db,'engineering_delivery'),3,'C, unrelated receipt, and the exact A');
  assert.equal(restarted.messages(1,id)[0].reply,acknowledgment,'the original delivered acknowledgment is not rewritten');
  assert.equal(await restarted.answerNext(),false);
});

test('dormant editorial and laboratory commands consume only their frozen exact acceptance receipts',async t=>{
  const fx=await setup(t);
  const id=fx.agent.say('用这段写稿，也起一个新的研究工单。','dormant-domains');
  const research={args:['research','idea-one','--spec',JSON.stringify({projectId:'lab',
    expectedVersion:fx.lab.detail('owner','idea-one').version,question:'这份材料怎么核对？',criteria:'区分确定信息和推测。',
    maxUnits:1,maxAttempts:1})],label:'核查材料'};
  fx.script(async()=>{assert.equal((await fx.delegate([draft('稿件入账'),research])).code,0);});
  await fx.agent.answerNext();
  const rows=new PikaDelegationStore(fx.db,'owner').list(turn(fx.db,id));
  fx.db.prepare('UPDATE pika_delegation_commands SET next_check_at=NULL,checks=6 WHERE owner_id=? AND turn_id=?')
    .run('owner',turn(fx.db,id));
  const editor=fx.admitDraft(JSON.parse(rows[0].response).input);
  const lab=fx.lab.start('owner',JSON.parse(rows[1].response).input);
  assert.equal(editor.status,'accepted');
  assert.equal(lab.status,'accepted');
  const [corrupt,next]=rows.toSorted((a,b)=>a.operation_id.localeCompare(b.operation_id));
  const restore=fx.db.prepare('UPDATE secretary_tool_receipts SET response=? WHERE owner_id=? AND operation_id=?');
  // Simulate the sort of malformed snapshot normal schema constraints reject.
  // Recovery must skip it and never block the other independently accepted row.
  fx.db.exec('PRAGMA ignore_check_constraints=ON');
  restore.run('{','owner',corrupt.operation_id);
  fx.db.exec('PRAGMA ignore_check_constraints=OFF');
  const restarted=await fx.restart();
  assert.equal(await restarted.dispatchNextDelegation(),true);
  assert.equal(fx.db.prepare('SELECT state FROM secretary_tool_receipts WHERE owner_id=? AND operation_id=?')
    .get('owner',next.operation_id).state,'completed');
  fx.db.prepare('UPDATE secretary_tool_receipts SET response=? WHERE owner_id=? AND operation_id=?')
    .run(corrupt.response,'owner',corrupt.operation_id);
  assert.equal(await restarted.dispatchNextDelegation(),true);
  assert.equal(await restarted.dispatchNextDelegation(),false);
  const facts=restarted.messageReceipt(id).delegation.commands;
  assert.deepEqual(facts.map(item=>[item.state,item.ticketKey,item.operationId]),[
    ['accepted',editor.ticketKey,rows[0].operation_id],['accepted',lab.ticketKey,rows[1].operation_id],
  ]);
  assert.equal(count(fx.db,'operations_owner_briefs'),1);
  assert.equal(count(fx.db,'idea_explorations'),1);
});

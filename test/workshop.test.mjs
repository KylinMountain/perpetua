import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Storage} from '../dist/core/storage.js';
import {Governance} from '../dist/core/governance.js';
import {EngineeringDelivery} from '../dist/business/engineering/engineering-delivery.js';
import {DesignWork} from '../dist/core/design-work.js';

// Workshop v2 with a temporary database and scripted receipts. No real model, project or ticket.
const owner='owner';
const said={
  frame:{title:'试用后为什么不回来',goal:'找出值得重复使用的场景。',assumptions:['用户记得上次的结果。']},
  voice1:{insight:'首次使用前先建项目。',reason:'有归属才会回来。',question:'谁会先建项目？'},
  voice2:{insight:'先建项目会让人流失。',reason:'第一步太重。',question:'能否先试再建？'},
  voice3:{insight:'保留上次的结果。',reason:'减少重复。',question:'保留什么？'},
  voice4:{insight:'看反馈质量。',reason:'点击率不能说明价值。',question:'怎么定义完成？'},
  reply:{to:[2],point:'可以先试后建，第二次打开再提示建项目。',reason:'第二次打开说明有重复需求。'},
  summary:{takeaway:'先验证重复场景，再决定是否先建项目。',directions:['先试后建'],unknowns:['周更作者占比'],questions:['只看周更作者呢？'],next:'访谈三位周更作者。',
    board:{agreed:['重复场景是前提'],split:['先建项目还是先试用'],verify:['周更作者占比'],next:'是否只服务周更作者？'}},
  plan:{title:'先试后建的首次体验',goal:'让第一次试用的人愿意第二次回来。',scope:'只改首次体验，不改计费。',tradeoffs:['先试后建降低门槛，但归属感弱'],
    steps:['首次直接试用','第二次打开提示建项目'],risks:['提示被忽略'],validation:['访谈三位周更作者'],open:['周更作者占比'],basis:['B 与 D 的公开回应'],confirmed:[]},
};
const board=(next='B 和 D 谁对？')=>({agreed:['重复场景是前提'],split:['B 要先建项目，D 担心流失'],verify:[],next});
const host=(action,extra={})=>({board:board(),action,reason:'B 与 D 意见相反',question:'请回应对方的理由',seats:action==='call'?[1,3]:[],...extra});

async function fixture(t,script,agent=(kind='codex')=>({kind,bin:'fixture'})) {
  const dir=await mkdtemp(join(tmpdir(),'workshop-'));
  const storage=await Storage.open(join(dir,'work.sqlite'));
  t.after(async()=>{storage.close();await rm(dir,{recursive:true,force:true});});
  const db=storage.db, governance=new Governance(storage);
  const delivery=new EngineeringDelivery(db,governance,owner,()=>({kind:'codex',bin:'fixture'}));
  const f={calls:[],now:Date.now(),signal:new AbortController().signal,db};
  f.service=new DesignWork({db,owner,governance,team:delivery.team,now:()=>f.now,agent,
    invoke:async call=>{
      f.calls.push(call);
      const value=await script(call,f);
      return {session:call.operationId,text:JSON.stringify(value)};
    },dispatch:async()=>assert.fail('no dispatch')});
  const {people}=f.service.roster();
  f.panel=people.slice(0,5).map(({id,version,kind},i)=>({id,version,kind,focus:['product','growth','experience','evidence','risk'][i]}));
  f.get=room=>f.service.list(undefined,room)[0];
  f.step=()=>f.service.next(f.signal);
  f.drain=async()=>{for(let i=0;i<40;i++)if(!await f.step())return;assert.fail('loop');};
  f.open=(extra={})=>f.service.create({source:'w-'+Math.random(),subject:'product',panel:f.panel,request:'试用后很少有人回来，怎么办？',
    rounds:3,calls:16,...extra}).room;
  return f;
}
const answer=(hosts)=>({stage},f)=>{
  if(stage==='facilitate') return hosts.shift() ?? host('close');
  if(stage.startsWith('reply')) return said.reply;
  if(stage==='compose'||stage==='amend') return said.plan;
  return said[stage];
};

test('blind voices are published together, then only invited seats speak and read the shared record',async t=>{
  const f=await fixture(t,answer([host('call'),host('close')]));
  const room=f.open();
  await f.drain();
  const row=f.get(room);
  assert.equal(row.stage,'concluded',JSON.stringify(row.error));
  // frame + 4 blind voices + facilitate + 2 replies + facilitate + summary
  assert.deepEqual(f.calls.map(c=>c.stage),['frame','voice1','voice2','voice3','voice4','facilitate','reply1','reply3','facilitate','summary']);
  for(const c of f.calls.slice(1,5)) for(const v of ['voice1','voice2','voice3','voice4'])
    if(c.stage!==v) assert.ok(!c.prompt.includes(said[v].insight),c.stage+' must not see '+v);
  const blind=f.calls.slice(1,5).map(c=>JSON.parse(c.prompt.split('\n').at(-1)).frame);
  assert.ok(blind.every(b=>JSON.stringify(b)===JSON.stringify(blind[0])));
  const reply1=f.calls[6].prompt, reply3=f.calls[7].prompt;
  assert.ok(reply1.includes(said.voice2.insight) && reply1.includes('请回应对方的理由'));
  assert.ok(reply3.includes(said.reply.point),'the second invited seat reads the first reply');
  assert.equal(f.calls.filter(c=>c.stage==='reply2'||c.stage==='reply4').length,0,'uninvited seats make no calls');
  const round=row.rounds[0];
  assert.deepEqual(round.record.map(e=>e.kind),['frame','voice','voice','voice','voice','facilitate','reply','reply','facilitate','summary']);
  assert.equal(round.record[6].round,1);
  assert.deepEqual(round.board,said.summary.board);
  assert.equal(row.workshop.used,1);
  assert.equal(row.remaining,16-10);
});

test('a note during the blind phase waits, a wrap ends early and a late note reopens a closing summary',async t=>{
  let room;
  const f=await fixture(t,answer([host('call'),host('close')]));
  room=f.open();
  await f.step();await f.step(); // frame, voice1
  f.service.act({kind:'note',room,source:'n1',message:'先看周更作者'});
  assert.equal(f.service.act({kind:'note',room,source:'n1',message:'先看周更作者'}).room,room);
  assert.throws(()=>f.service.act({kind:'note',room,source:'n1',message:'别的'}),/source_conflict/);
  await f.drain();
  const voices=f.calls.filter(c=>c.stage.startsWith('voice')).slice(1);
  assert.ok(voices.every(c=>!c.prompt.includes('先看周更作者')),'blind voices never see a note');
  assert.ok(f.calls.find(c=>c.stage==='facilitate').prompt.includes('先看周更作者'));
  assert.ok(f.calls.find(c=>c.stage==='reply1').prompt.includes('先看周更作者'));
  const note=f.get(room).rounds[0].record.find(e=>e.kind==='note');
  assert.equal(note.message,'先看周更作者');

  // A wrap during the floor skips the queued speaker.
  const g=await fixture(t,answer([host('call')]));
  const other=g.open();
  for(let i=0;i<7;i++) await g.step(); // frame, 4 voices, facilitate, reply1
  assert.equal(g.get(other).stage,'reply3');
  g.service.act({kind:'wrap',room:other,source:'w'});
  assert.equal(g.get(other).stage,'summary');
  await g.drain();
  assert.equal(g.calls.filter(c=>c.stage==='reply3').length,0);
  assert.equal(g.get(other).stage,'concluded');

  // A note that lands while the summary is in flight cannot be silently dropped.
  let release;
  const h=await fixture(t,async(call,f)=>{
    if(call.stage==='summary' && !release) { await new Promise(r=>release=r); }
    return answer([host('close')])(call,f);
  });
  const late=h.open({rounds:1,calls:10});
  for(let i=0;i<6;i++) await h.step(); // frame, voices, facilitate(close)
  assert.equal(h.get(late).stage,'summary');
  const pending=h.step();
  while(!release) await new Promise(r=>setTimeout(r,5));
  h.service.act({kind:'note',room:late,source:'late',message:'还要考虑团队版'});
  release();await pending;
  assert.notEqual(h.get(late).stage,'concluded');
  await h.drain();
  assert.equal(h.get(late).stage,'concluded');
  assert.ok(h.calls.at(-1).prompt.includes('还要考虑团队版'));
});

test('pause lets an in-flight reply land but claims no new step; clarify waits without calls',async t=>{
  let release;
  const script=answer([host('call'),host('ask',{question:'目标用户是谁？'}),host('close')]);
  const f=await fixture(t,async(call,f)=>{
    if(call.stage==='reply1' && !release) await new Promise(r=>release=r);
    return script(call,f);
  });
  const room=f.open();
  for(let i=0;i<6;i++) await f.step();
  const pending=f.step();
  while(!release) await new Promise(r=>setTimeout(r,5));
  const row=f.get(room);
  f.service.act({kind:'pause',room,version:row.version});
  release();await pending;
  assert.equal(f.get(room).rounds[0].record.filter(e=>e.kind==='reply').length,1,'the running reply was recorded');
  const before=f.calls.length;
  assert.equal(await f.step(),false);
  assert.equal(f.calls.length,before);
  f.service.act({kind:'continue',room,version:f.get(room).version});
  await f.drain();
  assert.equal(f.get(room).stage,'clarify');
  assert.equal(f.get(room).workshop.ask,'目标用户是谁？');
  const waited=f.calls.length;
  f.now+=3*86400000;
  assert.equal(await f.step(),false);
  assert.equal(f.calls.length,waited,'waiting for the owner costs nothing and does not expire');
  f.now-=3*86400000;
  f.service.act({kind:'note',room,source:'answer',message:'周更作者'});
  assert.equal(f.get(room).stage,'facilitate');
  await f.drain();
  assert.equal(f.get(room).stage,'concluded');
  assert.ok(f.calls.at(-2).prompt.includes('周更作者'));
});

test('owner calls are validated, count as rounds and the round limit leads to minutes',async t=>{
  const f=await fixture(t,answer([host('call'),host('call'),host('call')]));
  const room=f.open({rounds:2,calls:13});
  assert.throws(()=>f.service.act({kind:'call',room,source:'bad',seats:[5]}),/invalid|Too big/);
  assert.throws(()=>f.service.act({kind:'call',room,source:'self',seats:[0]}),/Too small|invalid/);
  f.service.act({kind:'call',room,source:'c1',seats:[4],message:'D 请说说流失数据'});
  await f.drain();
  const stages=f.calls.map(c=>c.stage);
  // the owner's call replaces the first facilitation; the host gets the remaining round
  assert.deepEqual(stages.slice(5),['reply4','facilitate','reply1','reply3','summary']);
  assert.ok(f.calls[5].prompt.includes('D 请说说流失数据'));
  const row=f.get(room);
  assert.equal(row.workshop.used,2);
  assert.equal(row.stage,'concluded');
  assert.deepEqual(row.rounds[0].record.filter(e=>e.kind==='called').map(e=>[e.round,e.seats]),[[1,[4]]]);
  assert.throws(()=>f.service.act({kind:'call',room,source:'c2',seats:[1]}),/changed/);
  // a follow-up keeps prior minutes and opens a fresh floor
  f.service.act({kind:'followup',room,version:row.version,message:'只看周更作者呢？'});
  assert.equal(f.get(room).workshop.used,0);
  assert.equal(f.get(room).remaining,5+2+3*2);
});

test('a detailed plan is reviewed blind, revised once, confirmed by digest and exported without dispatch',async t=>{
  let rejectOnce=true;
  const f=await fixture(t,async(call,g)=>{
    if(call.stage==='audit2' && rejectOnce) { rejectOnce=false; return {accepted:false,issues:['没有写放弃条件'],reason:'验证不完整'}; }
    if(call.stage.startsWith('audit')) return {accepted:true,issues:[],reason:'可以执行'};
    return answer([host('close')])(call,g);
  });
  const room=f.open({panel:f.panel.slice(0,3),calls:14});
  await f.drain();
  let row=f.get(room);
  assert.equal(row.stage,'concluded');
  assert.equal(row.workshop.planCalls,6);
  const before=f.calls.length;
  assert.equal(await f.step(),false,'minutes alone never spend writing calls');
  const request={kind:'plan',room,version:row.version,revision:row.revision,source:'p1',plan:'product',brief:'写给研发'};
  const {plan}=f.service.act(request);
  assert.equal(f.service.act({...request,version:f.get(room).version}).plan,plan,'replayed request returns the same plan');
  await f.drain();
  assert.deepEqual(f.calls.slice(before).map(c=>c.stage),['compose','audit1','audit2','amend','audit1','audit2']);
  const audits=f.calls.slice(before);
  assert.ok(!audits[2].prompt.includes('可以执行'),'the second reviewer cannot see the first verdict');
  assert.ok(audits[3].prompt.includes('没有写放弃条件'),'the author revises from the rejection');
  row=f.get(room);
  const current=row.plans[0];
  assert.equal(current.status,'passed');
  assert.equal(current.versions.length,2);
  assert.equal(current.versions[0].passed,false);
  assert.notEqual(current.versions[0].digest,current.versions[1].digest);
  assert.throws(()=>f.service.act({kind:'confirmPlan',room,plan,digest:current.versions[0].digest}),/plan_changed/);
  f.service.act({kind:'confirmPlan',room,plan,digest:current.versions[1].digest});
  f.service.act({kind:'confirmPlan',room,plan,digest:current.versions[1].digest});
  row=f.get(room);
  assert.equal(row.plans[0].status,'confirmed');
  assert.match(row.plans[0].markdown,/^# 先试后建的首次体验/);
  assert.match(row.plans[0].markdown,/## 具体步骤\n\n1\. 首次直接试用\n2\. 第二次打开提示建项目/);
  assert.match(row.plans[0].markdown,/已确认/);
  // asking for a change creates a new version; the old confirmation does not carry over
  f.service.act({kind:'revisePlan',room,version:row.version,plan,digest:current.versions[1].digest,source:'fix',message:'加上成本'});
  await f.drain();
  row=f.get(room);
  assert.equal(row.plans[0].versions.length,3);
  assert.ok(f.calls.find((c,i)=>i>before && c.stage==='amend' && c.prompt.includes('加上成本')));
  assert.equal(row.plans[0].status,'passed');
  assert.equal(row.plans[0].confirmed,current.versions[1].digest);
  for(const table of ['tickets','engineering_delivery','ideas','operations_draft_jobs'])
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM '+table).get().n,0,table);
});

test('a plan that still fails after one automatic revision waits for the owner',async t=>{
  const f=await fixture(t,async(call,g)=>call.stage.startsWith('audit') ? {accepted:false,issues:['步骤不可执行'],reason:'退回'} : answer([host('close')])(call,g));
  const room=f.open({panel:f.panel.slice(0,2),calls:13});
  await f.drain();
  const row=f.get(room);
  f.service.act({kind:'plan',room,version:row.version,revision:row.revision,source:'p',plan:'rfc'});
  await f.drain();
  const done=f.get(room);
  assert.equal(done.stage,'concluded');
  assert.equal(done.plans[0].status,'blocked');
  assert.equal(f.calls.filter(c=>c.stage==='amend').length,1);
  assert.throws(()=>f.service.act({kind:'confirmPlan',room,plan:done.plans[0].id,digest:done.plans[0].versions.at(-1).digest}),/plan_changed/);
});

test('an unknown reply on the floor is never reissued and resuming needs an explicit action',async t=>{
  const f=await fixture(t,async(call,g)=>{if(call.stage==='reply1')throw new Error('lost');return answer([host('call')])(call,g);});
  const room=f.open();
  await f.drain();
  assert.equal(f.get(room).error,'unknown');
  assert.equal(f.calls.filter(c=>c.stage==='reply1').length,1);
  await f.drain();
  assert.equal(f.calls.filter(c=>c.stage==='reply1').length,1);
  assert.throws(()=>f.service.act({kind:'resume',room,version:f.get(room).version}),/changed/);
});

test('each person follows their own department step for a tool until their profile names one',async t=>{
  const {employeeAgentStep}=await import('../dist/core/agents.js');
  const steps={engineering:'codex','operations.writer':'dsh','operations.reviewer':'claude','operations.topics':'dsh',lab:'claude',secretary:'dsh'};
  const f=await fixture(t,()=>assert.fail('no call'),(preferred,role)=>({kind:preferred ?? steps[employeeAgentStep[role] ?? 'engineering'],bin:'fixture'}));
  const kinds=Object.fromEntries(f.service.roster().people.map(p=>[p.name,p.kind]));
  assert.deepEqual(kinds,{秘书:'dsh',程远:'dsh',陈墨:'codex',小乔:'codex',林晓:'dsh',许言:'claude',方宁:'dsh',阿禾:'claude'});
});

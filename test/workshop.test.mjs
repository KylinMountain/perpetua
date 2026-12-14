import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Storage} from '../dist/core/storage.js';
import {Governance} from '../dist/core/governance.js';
import {EngineeringDelivery} from '../dist/business/engineering/engineering-delivery.js';
import {DesignWork} from '../dist/core/design-work.js';
import {historicalDatabase,historicalMigrations} from './helpers/historical-storage.mjs';
import {workshopReviewMigration} from '../dist/core/design-work-schema.js';
// The schema version just before the decision-review step, whatever migrations come after it.
const beforeReview=async()=>(await historicalMigrations()).indexOf(workshopReviewMigration);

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
  const f={calls:[],now:Date.now(),signal:new AbortController().signal,db,governance,team:delivery.team};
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
    if(call.stage.startsWith('audit') && rejectOnce) { rejectOnce=false; return {accepted:false,issues:['没有写放弃条件'],reason:'验证不完整'}; }
    if(call.stage.startsWith('audit')) return {accepted:true,issues:[],reason:'可以执行'};
    return answer([host('close')])(call,g);
  });
  const room=f.open({panel:f.panel.slice(0,3),calls:14});
  await f.drain();
  let row=f.get(room);
  assert.equal(row.stage,'concluded');
  assert.equal(row.workshop.planCalls,4);
  assert.equal(row.workshop.reviewer,2,'without a risk or evidence seat the last seat reviews');
  const before=f.calls.length;
  assert.equal(await f.step(),false,'minutes alone never spend writing calls');
  const request={kind:'plan',room,version:row.version,revision:row.revision,source:'p1',plan:'product',brief:'写给研发'};
  const {plan}=f.service.act(request);
  assert.equal(f.service.act({...request,version:f.get(room).version}).plan,plan,'replayed request returns the same plan');
  await f.drain();
  assert.deepEqual(f.calls.slice(before).map(c=>c.stage),['compose','audit2','amend','audit2'],'one designated reviewer, not everyone');
  const audits=f.calls.slice(before);
  assert.ok(audits[2].prompt.includes('没有写放弃条件'),'the author revises from the rejection');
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
  assert.deepEqual(kinds,{Pika:'dsh',程远:'dsh',周衡:'dsh',陈墨:'codex',小乔:'codex',林晓:'dsh',许言:'claude',方宁:'dsh',阿禾:'claude',江屿:'dsh'});
});

test('a seat with nothing new passes, and a late speaker reads a slimmed record while the host reads everything',async t=>{
  const hosts=[host('call',{seats:[1,2],question:'最早的问题'}),host('call',{seats:[1,2],question:'第二个问题'}),host('call',{seats:[3],question:'第三个问题'})];
  let second=0;
  const f=await fixture(t,(call,g)=>{
    if(call.stage==='reply2' && ++second===2) return {to:[],point:'无新增',reason:'B 已经说清楚了',pass:true};
    return answer(hosts)(call,g);
  });
  const room=f.open();
  await f.drain();
  const reply3=f.calls.find(c=>c.stage==='reply3').prompt;
  assert.ok(reply3.includes('第三个问题') && reply3.includes(said.voice1.insight));
  assert.ok(!reply3.includes('最早的问题'),'an old exchange that did not involve this seat is left out');
  assert.ok(f.calls.filter(c=>c.stage==='facilitate').at(-1).prompt.includes('最早的问题'),'the host still reads the whole record');
  const passed=f.get(room).rounds[0].record.filter(e=>e.kind==='reply' && e.value.pass);
  assert.equal(passed.length,1);
});

test('the room is briefed from system records and each speaker\'s own memory, and names what data is missing',async t=>{
  const f=await fixture(t,answer([host('close')]));
  for(const cmd of [{type:'CreateProject',payload:{title:'KnowLeaf',workspace:'/tmp/knowleaf'}},
    {type:'ActivateCharter',expectedVersion:1,payload:{purpose:'知识整理',reportIntervalMs:60000}}])
    assert.equal(f.governance.command(owner,{...cmd,projectId:'knowleaf',commandId:'k'+cmd.type,version:1}).verdict,'allow');
  f.db.prepare(`INSERT INTO tickets(owner_id,key,project_id,seq,department,title,record_kind,record_id,created_at)
    VALUES ('owner','KL-1','knowleaf',1,'engineering','导入书签失败','engineering_delivery','r1',1)`).run();
  const engineer=f.panel[1].id;
  assert.equal(f.team.memories.record({employeeId:engineer,projectId:'knowleaf',text:'书签导入上次因编码问题返工两次',
    sourceRef:'test',sourceDigest:'a'.repeat(64),validUntil:f.now+86400000}).status,'recorded');
  const room=f.open({project:'knowleaf'});
  await f.drain();
  assert.equal(f.get(room).stage,'concluded');
  const frame=f.calls.find(c=>c.stage==='frame').prompt;
  assert.ok(frame.includes('导入书签失败') && frame.includes('KnowLeaf') && frame.includes('用户行为数据'));
  assert.ok(f.calls.find(c=>c.stage==='voice1').prompt.includes('编码问题返工'),'the engineer brings his own memory');
  assert.ok(!f.calls.find(c=>c.stage==='voice2').prompt.includes('编码问题返工'),'other seats do not see it');
});

test('a confirmed plan comes back for review, and the lessons become each member\'s memory',async t=>{
  const f=await fixture(t,async(call,g)=>{
    if(call.stage.startsWith('audit')) return {accepted:true,issues:[],reason:'可以执行'};
    if(call.stage==='summary' && call.prompt.includes('决策复盘'))
      return {...said.summary,takeaway:'先试后建有效，但提示时机太早',lessons:[{seat:0,text:'首次体验的提示要等第二次打开'},{seat:2,text:'留存要按周看'}]};
    return answer([])(call,g);
  });
  const room=f.open({panel:f.panel.slice(0,3),calls:14});
  await f.drain();
  let row=f.get(room);
  f.service.act({kind:'plan',room,version:row.version,revision:row.revision,source:'p',plan:'product'});
  await f.drain();
  row=f.get(room);
  const plan=row.plans[0];
  f.service.act({kind:'confirmPlan',room,plan:plan.id,digest:plan.versions.at(-1).digest,review:30});
  assert.equal(f.get(room).reviewDue,0);
  f.now+=31*86400000;
  row=f.get(room);
  assert.equal(row.reviewDue,1);
  assert.equal(row.plans[0].reviewDue,true);
  f.service.act({kind:'review',room,version:row.version,plan:plan.id});
  assert.equal(f.service.act({kind:'review',room,version:f.get(room).version,plan:plan.id}).room,room,'a repeated request starts nothing new');
  await f.drain();
  row=f.get(room);
  assert.equal(row.rounds.length,2);
  assert.match(row.rounds[1].message,/^复盘：先试后建/);
  assert.ok(f.calls.find(c=>c.stage==='frame' && c.prompt.includes('"review"')),'the review round reads the confirmed plan');
  assert.equal(row.plans[0].outcome,'先试后建有效，但提示时机太早');
  assert.equal(row.reviewDue,0);
  const host=f.team.memories.recall(f.panel[0].id).map(m=>m.text);
  assert.deepEqual(host,['首次体验的提示要等第二次打开']);
  assert.deepEqual(f.team.memories.recall(f.panel[2].id).map(m=>m.text),['留存要按周看']);
  assert.deepEqual(f.team.memories.recall(f.panel[1].id),[]);
  // The next meeting sees the reviewed decision among past decisions.
  const next=f.open({source:'next'});
  await f.drain();
  assert.ok(f.calls.filter(c=>c.stage==='frame').at(-1).prompt.includes('提示时机太早'));
});

// Regressions reported in review of f6cfd94.
test('a database that already ran the first workshop migration upgrades in place',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'workshop-upgrade-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'old.sqlite');
  (await historicalDatabase(path,await beforeReview())).close();
  const storage=await Storage.open(path);
  t.after(()=>storage.close());
  assert.deepEqual(storage.db.prepare('SELECT review_at,reviewed,outcome,reviewers FROM discussion_plans').all(),[]);
});

async function reviewedRoom(t,script) {
  const f=await fixture(t,async(call,g)=>{
    if(call.stage.startsWith('audit')) return {accepted:true,issues:[],reason:'OK'};
    return (await script?.(call,g)) ?? answer([])(call,g);
  });
  const room=f.open({panel:f.panel.slice(0,3),calls:14});
  await f.drain();
  const row=f.get(room);
  f.service.act({kind:'plan',room,version:row.version,revision:row.revision,source:'plan',plan:'product'});
  await f.drain();
  const plan=f.get(room).plans[0];
  f.service.act({kind:'confirmPlan',room,plan:plan.id,digest:plan.versions.at(-1).digest});
  f.service.act({kind:'review',room,version:f.get(room).version,plan:plan.id});
  return {f,room,plan};
}

test('a late correction during a review summary keeps the stale lesson out of memory',async t=>{
  let release,started,count=0;
  const busy=new Promise(r=>started=r);
  const {f,room}=await reviewedRoom(t,async call=>{
    if(call.stage!=='summary' || !call.prompt.includes('决策复盘')) return;
    if(!count++) await new Promise(r=>{release=r;started();});
    const statement=count===1?'STALE':'CURRENT';
    return {...said.summary,takeaway:statement,lessons:[{seat:0,text:statement}]};
  });
  while(f.get(room).stage!=='summary') if(!await f.step()) assert.fail(f.get(room).error);
  const pending=f.step();
  await busy;
  f.service.act({kind:'note',room,source:'late',message:'数据有误，不能说有效'});
  release();await pending;
  assert.deepEqual(f.team.memories.recall(f.panel[0].id),[],'nothing is learned before the round closes');
  await f.drain();
  const row=f.get(room);
  assert.equal(row.stage,'concluded');
  assert.equal(row.plans[0].outcome,'CURRENT');
  assert.deepEqual(f.team.memories.recall(f.panel[0].id).map(m=>m.text),['CURRENT']);
});

test('lessons enter memory as unconfirmed judgments; the owner confirms or voids each one',async t=>{
  const {f,room}=await reviewedRoom(t,call=>call.stage==='summary' && call.prompt.includes('决策复盘') ?
    {...said.summary,takeaway:'有效',lessons:[{seat:0,text:'提示要晚一点'},{seat:1,text:'先建项目更好'}]} : undefined);
  await f.drain();
  let lessons=f.get(room).plans[0].lessons;
  assert.deepEqual(lessons.map(l=>[l.text,l.state]),[['提示要晚一点','pending'],['先建项目更好','pending']]);
  const [good,bad]=lessons;
  f.service.act({kind:'lesson',room,employee:good.employee,memory:good.memory,verdict:'confirm'});
  f.service.act({kind:'lesson',room,employee:good.employee,memory:good.memory,verdict:'confirm'});
  f.service.act({kind:'lesson',room,employee:bad.employee,memory:bad.memory,verdict:'void'});
  lessons=f.get(room).plans[0].lessons;
  assert.deepEqual(lessons.map(l=>l.state),['confirmed','void']);
  assert.deepEqual(f.team.memories.recall(f.panel[1].id),[],'a voided lesson is forgotten');
  const kept=f.team.memories.recall(f.panel[0].id);
  assert.deepEqual(kept.map(m=>[m.text,m.confidence]),[['提示要晚一点','verified']]);
  // The next meeting labels memory by how sure it is.
  const next=f.open({source:'after',panel:f.panel.slice(0,3),calls:14});
  await f.drain();
  assert.ok(f.calls.filter(c=>c.stage==='frame').at(-1).prompt.includes('【老板确认的经验】提示要晚一点'));
});

test('a project meeting reads its own project and decisions, not the rest of the portfolio',async t=>{
  const f=await fixture(t,c=>c.stage.startsWith('audit')?{accepted:true,issues:[],reason:'ok'}:answer([])(c));
  for(let i=0;i<13;i++) for(const cmd of [{type:'CreateProject',payload:{title:'p'+String(i).padStart(2,'0'),workspace:'/tmp/workshop-fake-'+i}},
    {type:'ActivateCharter',expectedVersion:1,payload:{purpose:'fixture',reportIntervalMs:60000}}])
    f.governance.command(owner,{version:1,commandId:'create'+i+cmd.type,projectId:'p'+i,...cmd});
  const room=f.open({project:'p0',request:'SCOPE_A_ONLY'});
  await f.drain();
  const row=f.get(room);
  f.service.act({kind:'plan',room,version:row.version,revision:row.revision,source:'a',plan:'product'});
  await f.drain();
  const plan=f.get(room).plans[0];
  f.service.act({kind:'confirmPlan',room,plan:plan.id,digest:plan.versions.at(-1).digest});
  f.open({project:'p12'});
  await f.drain();
  const prompt=f.calls.find(c=>c.projectId==='p12' && c.stage==='frame').prompt;
  assert.ok(!prompt.includes('SCOPE_A_ONLY'),'another project\'s decision stays out');
  assert.ok(prompt.includes('"title":"p12"'),'the 13th project still sees itself');
  assert.ok(!prompt.includes('"title":"p03"'),'no portfolio for a project meeting');
  f.open({subject:'strategy',source:'s',panel:f.panel.slice(0,3),calls:14});
  await f.drain();
  const strategy=f.calls.filter(c=>c.stage==='frame').at(-1).prompt;
  assert.ok(strategy.includes('SCOPE_A_ONLY') && strategy.includes('"title":"p12"'),'strategy sees every project and decision');
});

test('an architecture RFC gets a second independent reviewer, and so does an explicit request',async t=>{
  const f=await fixture(t,async(call,g)=>call.stage.startsWith('audit')?{accepted:true,issues:[],reason:'ok'}:answer([])(call,g));
  const room=f.open();
  await f.drain();
  let row=f.get(room);
  const before=f.calls.length;
  f.service.act({kind:'plan',room,version:row.version,revision:row.revision,source:'rfc',plan:'rfc'});
  await f.drain();
  row=f.get(room);
  assert.deepEqual(row.plans[0].reviewers,[4,3],'risk seat first, then evidence');
  assert.deepEqual(f.calls.slice(before).map(c=>c.stage),['compose','audit4','audit3']);
  assert.ok(!f.calls.at(-1).prompt.includes('"reviews"'),'the second reviewer does not see the first verdict');
  assert.equal(row.plans[0].status,'passed');
  f.service.act({kind:'plan',room,version:row.version,revision:row.revision,source:'ops',plan:'ops',second:false});
  await f.drain();
  assert.deepEqual(f.get(room).plans[1].reviewers,[4]);
  f.service.act({kind:'plan',room,version:f.get(room).version,revision:row.revision,source:'ops2',plan:'ops',second:true});
  await f.drain();
  assert.deepEqual(f.get(room).plans[2].reviewers,[4,3]);
});

// Fixes for the code review of 1e2a823.
test('changing a department tool keeps the room usable and the next call uses the new tool',async t=>{
  const tools={engineering:'codex'};
  const f=await fixture(t,answer([]),(preferred)=>({kind:preferred ?? tools.engineering,bin:'fixture'}));
  const room=f.open({panel:f.panel.slice(0,3),calls:14});
  await f.drain();
  assert.equal(f.get(room).stage,'concluded');
  tools.engineering='claude';
  const row=f.get(room);
  assert.equal(row.error,null,'a concluded room is not frozen by a settings change');
  f.service.act({kind:'followup',room,version:row.version,message:'换个角度'});
  await f.drain();
  assert.equal(f.get(room).stage,'concluded');
  assert.equal(f.calls.at(-1).agent.kind,'claude');
});

test('an interrupted review is not stuck, and a re-confirmed version gets its own review',async t=>{
  let reviews=0;
  const {f,room,plan}=await reviewedRoom(t,call=>call.stage==='summary' && call.prompt.includes('决策复盘') ?
    {...said.summary,takeaway:'第 '+(++reviews)+' 次复盘',lessons:[{seat:0,text:'经验 '+reviews}]} : undefined);
  let row=f.get(room);
  assert.equal(row.plans[0].reviewing,true);
  assert.equal(row.plans[0].reviewDue,false);
  await f.drain();
  row=f.get(room);
  assert.equal(row.plans[0].reviewed,true);
  assert.equal(row.plans[0].reviewing,false);
  // Revise and re-confirm: a new decision with a new review date and a review that writes fresh lessons.
  f.service.act({kind:'followup',room,version:row.version,message:'再讨论一次'});
  await f.drain();
  row=f.get(room);
  f.service.act({kind:'plan',room,version:row.version,revision:row.revision,source:'p2',plan:'product'});
  await f.drain();
  const second=f.get(room).plans[1];
  f.service.act({kind:'confirmPlan',room,plan:second.id,digest:second.versions.at(-1).digest,review:7});
  f.now+=8*86400000;
  assert.equal(f.get(room).plans[1].reviewDue,true);
  f.service.act({kind:'review',room,version:f.get(room).version,plan:second.id});
  await f.drain();
  assert.equal(f.get(room).plans[1].outcome,'第 2 次复盘');
  assert.deepEqual(f.team.memories.recall(f.panel[0].id).map(m=>m.text).sort(),['经验 1','经验 2']);
  // A cancelled room does not show a review as running forever.
  const other=await reviewedRoom(t);
  const live=other.f.get(other.room);
  other.f.service.act({kind:'cancel',room:other.room,version:live.version});
  assert.equal(other.f.service.list(undefined,other.room)[0].plans[0].reviewing,false);
  void plan;
});

test('a retried plan request returns the plan even after the room moved on',async t=>{
  const f=await fixture(t,async(call,g)=>call.stage.startsWith('audit')?{accepted:true,issues:[],reason:'ok'}:answer([])(call,g));
  const room=f.open({panel:f.panel.slice(0,3),calls:14});
  await f.drain();
  const row=f.get(room);
  const request={kind:'plan',room,version:row.version,revision:row.revision,source:'retry',plan:'product',brief:''};
  const {plan}=f.service.act(request);
  await f.drain();
  assert.equal(f.service.act(request).plan,plan);
  assert.throws(()=>f.service.act({...request,brief:'别的'}),/source_conflict/);
});

test('a strategy meeting carries project lessons, and missing feeds are named without denying report figures',async t=>{
  const f=await fixture(t,answer([]));
  for(const cmd of [{type:'CreateProject',payload:{title:'KnowLeaf',workspace:'/tmp/kl'}},
    {type:'ActivateCharter',expectedVersion:1,payload:{purpose:'知识整理',reportIntervalMs:60000}}])
    f.governance.command(owner,{...cmd,projectId:'kl',commandId:'kl'+cmd.type,version:1});
  f.team.memories.record({employeeId:f.panel[0].id,projectId:'kl',text:'KnowLeaf 的周更用户最稳定',confidence:'verified',
    sourceRef:'test',sourceDigest:'b'.repeat(64),validUntil:f.now+86400000});
  f.open({subject:'strategy',source:'s',panel:f.panel.slice(0,3),calls:14});
  await f.drain();
  const frame=f.calls.find(c=>c.stage==='frame').prompt;
  assert.ok(frame.includes('【老板确认的经验】KnowLeaf 的周更用户最稳定'));
  assert.ok(frame.includes('部门汇报里出现的数字可以引用'));
});

test('a database from the unreleased build that already had review columns still upgrades',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'workshop-early-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'early.sqlite');
  const db=await historicalDatabase(path,await beforeReview());
  db.exec('ALTER TABLE discussion_plans ADD COLUMN review_at INTEGER; ALTER TABLE discussion_plans ADD COLUMN reviewed TEXT; ALTER TABLE discussion_plans ADD COLUMN outcome TEXT;');
  db.close();
  const storage=await Storage.open(path);
  t.after(()=>storage.close());
  assert.deepEqual(storage.db.prepare('SELECT review_at,reviewed,outcome,reviewers FROM discussion_plans').all(),[]);
  assert.deepEqual(storage.db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('a launched product can be handed to 运营部, and the ledger shows effort against an empty return',async t=>{
  const {execFileSync}=await import('node:child_process');
  const f=await fixture(t,answer([]));
  const repo=await mkdtemp(join(tmpdir(),'ledger-repo-'));
  t.after(()=>rm(repo,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('git',['-C',repo,...args],{env:{...process.env,GIT_AUTHOR_NAME:'t',GIT_AUTHOR_EMAIL:'t@t',GIT_COMMITTER_NAME:'t',GIT_COMMITTER_EMAIL:'t@t'}});
  git('init','-q');
  for(let i=0;i<21;i++) git('commit','-q','--allow-empty','-m','c'+i);
  for(const [id,workspace] of [['alpha',repo],['trading','/tmp/no-such-workspace']])
    for(const cmd of [{type:'CreateProject',payload:{title:id,workspace}},{type:'ActivateCharter',expectedVersion:1,payload:{purpose:'test',reportIntervalMs:60000}}])
      assert.equal(f.governance.command(owner,{...cmd,projectId:id,commandId:id+cmd.type,version:1}).verdict,'allow');
  const version=f.db.prepare("SELECT version FROM projects WHERE id='trading'").get().version;
  assert.equal(f.governance.command(owner,{version:1,type:'RecordProjectDirective',projectId:'trading',commandId:'to-business',expectedVersion:version,
    payload:{kind:'handover',payload:{department:'business'}}}).verdict,'allow');
  assert.equal(f.db.prepare("SELECT department FROM project_department WHERE project_id='trading'").get().department,'business');
  const {ledgerSettled}=await import('../dist/core/business-ledger.js');
  assert.equal(f.service.ledger().rows.find(r=>r.project==='alpha')?.counting ?? true,true,'counting never blocks the inbox');
  await ledgerSettled();
  const ledger=f.service.ledger();
  const alpha=ledger.rows.find(r=>r.project==='alpha');
  assert.equal(alpha.commits,21);
  assert.equal(alpha.flag,'本周投入很多，没有任何回报记录');
  assert.equal(alpha.earnings,null,'nothing records earnings yet, so none is invented');
  assert.deepEqual(ledger.newProjects.map(p=>p.project).sort(),['alpha','trading']);
  assert.equal(ledger.totals.earnings,null);
});

test('every meeting seats the business lead and its minutes must answer the money question',async t=>{
  const f=await fixture(t,(call,g)=>call.stage==='summary'
    ? {...said.summary,business:{path:'按次部署收费',customer:'TradingAgents 的老用户',cost:'一篇文章加一次问卷',verdict:'待验证'}}
    : answer([])(call,g));
  const people=f.service.roster().people;
  assert.ok(people.some(p=>p.name==='周衡' && p.roles.includes('business_lead')));
  const {subjects}=f.service.roster();
  for(const [key,subject] of Object.entries(subjects)) assert.equal(subject.cast[1],'business_lead',key+' seats the business lead second');
  const room=f.open({panel:f.panel.slice(0,3),calls:14});
  await f.drain();
  assert.ok(f.calls.find(c=>c.stage==='summary').prompt.includes('business 必填'));
  assert.equal(f.get(room).rounds[0].minutes.business.verdict,'待验证');
});

test('a person whose tool has no text path here still attends through a labelled stand-in',async t=>{
  const f=await fixture(t,answer([]),(preferred,role)=>role==='engineer'
    ? {kind:'codex',bin:'fixture',standIn:'claude'} : {kind:preferred ?? 'dsh',bin:'fixture'});
  const engineer=f.service.roster().people.find(p=>p.name==='陈墨');
  assert.deepEqual([engineer.kind,engineer.standIn],['codex','claude']);
  assert.equal(f.service.roster().people.find(p=>p.name==='林晓').standIn,null);
});

test('the ledger counts a shared repository once and includes readable detached worktrees',async t=>{
  const {execFileSync}=await import('node:child_process');
  const {ledgerSettled}=await import('../dist/core/business-ledger.js');
  const f=await fixture(t,answer([]));
  const repo=await mkdtemp(join(tmpdir(),'ledger-shared-'));
  const tree=join(repo+'-tree');
  t.after(()=>Promise.all([rm(repo,{recursive:true,force:true}),rm(tree,{recursive:true,force:true})]));
  const env={...process.env,GIT_AUTHOR_NAME:'t',GIT_AUTHOR_EMAIL:'t@t',GIT_COMMITTER_NAME:'t',GIT_COMMITTER_EMAIL:'t@t'};
  const git=(dir,...args)=>execFileSync('git',['-C',dir,...args],{env});
  git(repo,'init','-q');
  for(let i=0;i<3;i++) git(repo,'commit','-q','--allow-empty','-m','b'+i);
  git(repo,'worktree','add','-q','--detach',tree);
  for(let i=0;i<2;i++) git(tree,'commit','-q','--allow-empty','-m','d'+i);
  for(const id of ['one','two'])
    for(const cmd of [{type:'CreateProject',payload:{title:id,workspace:repo}},{type:'ActivateCharter',expectedVersion:1,payload:{purpose:'t',reportIntervalMs:60000}}])
      f.governance.command(owner,{...cmd,projectId:id,commandId:id+cmd.type,version:1});
  f.service.ledger();
  await ledgerSettled();
  const ledger=f.service.ledger();
  const one=ledger.rows.find(r=>r.project==='one');
  assert.equal(one.commits,5,'detached worktree commits count');
  assert.equal(one.shared,1);
  assert.equal(ledger.totals.commits,5,'a shared repository counts once');
});

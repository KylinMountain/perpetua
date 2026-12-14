import assert from 'node:assert/strict';
import {test} from 'node:test';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Storage} from '../dist/core/storage.js';
import {Governance} from '../dist/core/governance.js';
import {EngineeringDelivery} from '../dist/business/engineering/engineering-delivery.js';
import {DesignWork} from '../dist/core/design-work.js';
import {controlServer} from '../dist/core/control.js';

const owner='owner',project='topics',source='test-source',request='列表默认展示 7 天还是 30 天？保留历史检索。';
const input={project,source,request};
const answers={
  draft:{terms:{kind:'tradeoff',question:'选题默认展示几天？',scope:'仅修改首次打开列表的范围',options:['最近 7 天','最近 30 天'],evidence:'每天约十条，周更和月刊都在使用。'},risks:['可能错过较早的内容','需要浏览约三百条']},
  repair:{terms:{kind:'tradeoff',question:'选题默认展示几天？',scope:'仅修改首次打开列表的范围',options:['最近 7 天','最近 30 天'],evidence:'按 UTC 比较'},risks:['明确日期边界','需要浏览三百条']},
  first:{choice:0,evidence:'本周热点更容易找到',blocker:''},
  second:{choice:1,evidence:'月刊能少切换几次日期',blocker:''},
  rebut:{evidence:'旧条目也能通过关键词检索，但需要记住关键词。'},
  resolve:{evidence:'两种范围都保留全历史搜索。',recommended:0,reason:'浏览成本更低',consequence:'保持现状',blocked:false},
  fact:{verifiedChoice:0,evidence:'原始材料中有明确数值。'},
  revise:{body:'列表默认最近 30 天。保留全历史搜索，按本地自然日验收。'},
  checkA:{accepted:true,evidence:'检查边界与选择一致'},checkB:{accepted:true,evidence:'历史检索保留'},
};
async function fixture(t,options={}) {
  const dir=await mkdtemp(join(tmpdir(),'design-service-'));
  const path=join(dir,'work.sqlite');
  let storage;
  const f={calls:[],now:Date.now(),signal:new AbortController().signal};
  f.open=async()=>{
    storage=await Storage.open(path);
    const db=f.db=storage.db, governance=f.governance=new Governance(storage);
    const delivery=f.delivery=new EngineeringDelivery(db,governance,owner,()=>({kind:'codex',bin:'fixture'}));
    f.config={db,owner,governance,team:delivery.team,now:()=>f.now,agent:(kind='codex')=>({kind,bin:'fixture'}),
      invoke:async call=>{
        f.calls.push(call);
        const value=await options.answer?.(call,f) ?? answers[call.stage];
        return {session:options.session ?? call.operationId,text:JSON.stringify(value)};
      },
      dispatch:async (data,accept)=>{
        options.beforeDispatch?.(f);
        return delivery.dispatch(data,accept);
      }};
    f.service=new DesignWork(f.config);
    f.service.recover();
  };
  f.restart=async()=>{storage.close();await f.open();};
  t.after(async()=>{storage.close();await rm(dir,{recursive:true,force:true});});
  await f.open();
  f.add=(name)=> {
    for(const cmd of [{type:'CreateProject',payload:{title:'选题列表',workspace:dir+'/'+name}},
      {type:'ActivateCharter',expectedVersion:1,payload:{purpose:'验证列表设计',reportIntervalMs:60000}}])
      assert.equal(f.governance.command(owner,{...cmd,projectId:name,commandId:name+cmd.type,version:1}).verdict,'allow');
  };
  f.add(project);
  f.row=()=>f.service.list(project)[0];
  f.act=(kind,extra={})=>{const {room,version}=f.row();return f.service.act({kind,room,version,...extra});};
  f.drain=async()=>{for(let i=0;i<26;i++)if(!await f.service.next(f.signal))return;assert.fail('loop');};
  f.decide=()=>{const {revision,issue}=f.row().decision;return f.act('decide',{revision,issue,selection:1});};
  f.count=()=>f.db.prepare('SELECT count(*) AS n FROM engineering_delivery').get().n;
  return f;
}

test('real queue and isolated providers: immutable version, one choice, separate grant, durable ticket',async t=>{
  const f=await fixture(t);
  const created=f.service.create(input);
  assert.deepEqual(f.service.create(input),created);
  assert.throws(()=>f.service.create({...input,request:'完全不同的问题'}),/source_conflict/);
  assert.throws(()=>f.service.create({...input,actor:'forged'}));
  await f.service.next(f.signal);
  await f.service.next(f.signal);
  assert.equal(f.row().history.length,1);
  assert.equal(f.row().decision,undefined);
  await f.restart();await f.drain();
  assert.equal(f.calls.length,5);
  assert.ok(!f.calls[2].prompt.includes(answers.first.evidence));
  assert.equal(f.calls[1].prompt.split('\n').at(-1),f.calls[2].prompt.split('\n').at(-1));
  assert.equal(f.row().stage,'decide');
  const {revision,issue}=f.row().decision;
  assert.throws(()=>f.act('decide',{revision,issue:'old',selection:0}),/changed/);
  f.decide();await f.restart();await f.drain();
  assert.equal(f.count(),0);
  assert.equal(f.row().stage,'ready');
  assert.equal(f.row().history.filter(i=>i.kind==='decide').length,1);
  assert.throws(()=>f.act('authorize',{revision}),/changed/);
  f.act('authorize',{revision:f.row().revision});
  f.act('withdraw');await f.drain();assert.equal(f.count(),0);
  f.act('authorize',{revision:f.row().revision});
  await f.restart();await f.drain();
  assert.equal(f.row().stage,'sent',JSON.stringify(f.row()));
  assert.ok(f.row().ticket);
  await f.restart();await f.drain();
  assert.equal(f.count(),1);
  assert.equal(f.calls.length,8);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM department_calls').get().n,8);
});

test('revoking a grant during placement rolls back ticket acceptance',async t=>{
  const f=await fixture(t,{beforeDispatch:f=>f.act('withdraw')});
  f.service.create(input);await f.drain();f.decide();await f.drain();
  f.act('authorize',{revision:f.row().revision});await f.drain();
  assert.equal(f.count(),0);
  assert.equal(f.row().stage,'ready');
  assert.equal(f.row().granted,false);
});

test('fact verification never creates an owner vote, deadlines require explicit resumption',async t=>{
  const f=await fixture(t,{answer:({stage})=>stage==='draft'?{...answers.draft,terms:{...answers.draft.terms,kind:'fact'}}:undefined});
  f.service.create(input);
  f.now+=86400001;await f.drain();assert.equal(f.row().error,'expired');
  assert.equal(f.calls.length,0);f.act('resume');await f.drain();
  assert.equal(f.row().stage,'ready');
  assert.ok(f.calls.some(i=>i.stage==='fact'));
  assert.equal(f.row().decision,undefined);
});

test('independent role, project, active mandate and session checks fail closed',async t=>{
  const f=await fixture(t,{session:'reused'});
  assert.throws(()=>f.service.create({...input,project:'missing'}),/unavailable/);
  f.service.create(input);
  assert.deepEqual(new DesignWork({...f.config,owner:'other'}).list(),[]);
  await f.drain();assert.equal(f.row().error,'session');
  assert.equal(f.row().history.length,1);
  f.db.prepare("UPDATE projects SET state='paused' WHERE id=?").run(project);
  assert.equal(f.row().error,'changed');
  assert.throws(()=>f.act('resume'),/changed/);
});

test('interrupted and late attempts never auto-relaunch or advance another project',async t=>{
  const f=await fixture(t,{answer:async({projectId})=>{if(projectId===project)throw new Error('lost');}});
  f.service.create(input);
  await f.drain();await f.restart();await f.drain();
  assert.equal(f.row().error,'unknown');
  assert.equal(f.calls.length,1);
  f.add('another');f.service.create({...input,project:'another'});await f.drain();
  assert.equal(f.service.list('another')[0].stage,'decide');
  assert.equal(f.calls.length,6);
});

test('a blocked disagreement stays with the team and a new scope gets a new room',async t=>{
  const f=await fixture(t,{answer:({stage})=>stage==='first'?{...answers.first,blocker:'缺少日期边界依据'}:undefined});
  const initial=f.service.create(input);await f.drain();
  assert.equal(f.row().stage,'unresolved');
  assert.equal(f.row().decision,undefined);
  const next=f.act('replace',{source:'next',request:'只修改列表日期范围，按 UTC 核验'});
  assert.notEqual(next.room,initial.room);
  assert.equal(f.service.list().length,1);
  assert.equal(f.service.list()[0].stage,'draft');
});

test('rejection consumes the remaining budget and both verifications restart on the revision',async t=>{
  let round=0;
  const f=await fixture(t,{answer:({stage})=>{
    if(stage==='revise')return {body:answers.revise.body+' revision '+(++round)};
    if(stage==='checkB' && round===1)return {accepted:false,evidence:'漏掉跨天场景'};
  }});
  f.service.create({...input,calls:8});await f.drain();f.decide();await f.drain();
  assert.equal(f.row().error,'budget');assert.equal(f.row().rejection,'漏掉跨天场景');
  f.act('resume');await f.drain();
  assert.equal(f.row().stage,'ready');
  assert.equal(f.calls.filter(c=>c.stage==='checkA').length,2);
  assert.equal(f.row().history.filter(i=>i.kind==='decide').length,1);
});

const playwright=process.env.PERPETUA_PLAYWRIGHT_MODULE;
test('workbench intake, decision, independent checks and explicit handoff on a test project',{skip:!playwright},async t=>{
  const f=await fixture(t);
  for (const [role,name,runtime] of [['editor','林晓','codex'],['channel_operator','方宁','claude'],['engineer','陈墨','dsh']]) {
    const {id,department,instructions,version}=f.delivery.team.resolveRecipient({role}).employee;
    assert.ok(f.delivery.team.save({id,department,instructions,role,expectedVersion:version,name,runtime}));
  }
  const token='isolated-ui-test';
  const server=controlServer(f.governance,{ownerId:owner,token,delivery:f.delivery,designWork:f.service});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base='http://127.0.0.1:'+server.address().port;
  assert.equal((await fetch(base+'/v1/designs?project=topics')).status,401);
  const {chromium}=await import(playwright);
  const browser=await chromium.launch({executablePath:process.env.PERPETUA_BROWSER_EXECUTABLE});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1390,height:940}});
  page.setDefaultTimeout(5000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const out=process.env.PERPETUA_SCREENSHOT_DIR;
  const shot=async name=>{if(out)await page.screenshot({path:out+'/'+name+'.png',fullPage:true,animations:'disabled'});};
  const refresh=async()=>page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  const click=async name=>page.getByRole('button',{name,exact:true}).click();
  try {
    await page.goto(base+'/#/secretary');
    await page.locator('#token').fill(token);
    await click('连接');
    await page.locator('#secretary-text').fill(request);
    await click('发起讨论');
    await page.locator('#rt-subjects').getByRole('button',{name:'比较方案'}).click();
    assert.equal(await page.locator('#design-request').inputValue(),request);
    await click('＋ 关联项目');
    await page.locator('#rt-projects').getByText('选题列表',{exact:true}).click();
    // Out of the box the comparison seats the default engineer, QA and researcher.
    assert.equal(await page.locator('#design-count').textContent(),'3 / 3');
    assert.match(await page.locator('#design-seats .rt-person').first().textContent(),/陈墨/);
    assert.equal(await page.locator('#design-confirm').isDisabled(),false);
    await click('邀请林晓');
    await page.getByRole('button',{name:/^讨论者 1，/}).click();
    await click('邀请方宁');
    await page.getByRole('button',{name:/^讨论者 2，/}).click();
    await click('邀请陈墨');
    await click('与方宁交换席位');
    await click('与陈墨交换席位');
    await click('讨论者 1，方宁');
    await click('风险与验证');
    await click('交互体验');
    assert.ok(await page.getByRole('button',{name:'邀请方宁，已入会'}).isDisabled());
    await page.setViewportSize({width:375,height:812});
    assert.ok(await page.locator('#design-dialog').evaluate(el=>el.scrollWidth<=el.clientWidth));
    await shot('intake-phone');
    await page.setViewportSize({width:1390,height:940});
    await shot('intake');
    await click('确认发起讨论');
    await page.locator('.proposal-track').waitFor();
    await f.drain();await refresh();
    await page.getByText('意见有分歧').waitFor();
    await shot('split');
    await page.setViewportSize({width:375,height:812});
    await shot('split-phone');
    await page.setViewportSize({width:1390,height:940});
    await click('比较方案并选择');
    await page.getByRole('radio',{name:/最近 30 天/}).check();
    await shot('choice');
    await page.getByRole('button',{name:/确认选择/}).click();
    await page.locator('.proposal-track').getByText('负责人修订',{exact:true}).waitFor();
    await f.drain();await refresh();
    await page.getByText('复核通过',{exact:true}).waitFor();
    await shot('ready');
    await page.locator('.review-strip summary').last().click();
    await page.locator('.review-strip .design-body').last().waitFor();
    await page.getByText('查看方案与评审记录',{exact:true}).click();
    assert.equal(f.count(),0);
    await click('转为工单');
    await click('研发实施 研发部');
    await page.locator('#convert-project').selectOption(project);
    await click('确认创建工单');
    await page.locator('.meeting-links a').first().waitFor();
    assert.equal(f.count(),1);
    await page.setViewportSize({width:375,height:812});
    assert.equal(await page.getByRole('button',{name:'撤回实施授权'}).count(),0);
    if (await page.locator('#notice').isVisible()) await page.locator('#notice').click();
    await shot('ticket');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    assert.deepEqual(errors,[]);
  } catch (error) {
    await shot('problem');
    console.log(errors,await page.locator('body').innerText().then(value=>value.slice(0,900)));
    throw error;
  }
});

test('a changed verification receipt invalidates the approved handoff',async t=>{
  const f=await fixture(t);
  f.service.create(input);await f.drain();f.decide();await f.drain();
  f.act('authorize',{revision:f.row().revision});
  f.db.prepare("UPDATE design_turns SET receipt=? WHERE stage='checkA'").run(JSON.stringify({accepted:true,evidence:'different'}));
  await f.drain();
  assert.equal(f.count(),0);
  assert.ok(f.row().error);
  f.act('withdraw');assert.equal(f.row().granted,false);
});

test('reviewer selection rejects missing roles and conflicting replays without consuming calls',async t=>{
  const f=await fixture(t);
  const qa=f.delivery.team.resolveRecipient({role:'qa'}).employeeId;
  const peer=f.delivery.team.resolveRecipient({role:'researcher'}).employeeId;
  assert.throws(()=>f.service.create({...input,reviewers:[qa,qa]}),/missing_researcher/);
  assert.throws(()=>f.service.create({...input,reviewers:['missing',peer]}),/missing_qa/);
  f.service.create({...input,reviewers:[qa,peer]});
  assert.throws(()=>f.service.create({...input,reviewers:[qa,peer],calls:9}),/source_conflict/);
  assert.equal(f.calls.length,0);
  f.db.prepare("UPDATE employees SET status='suspended' WHERE owner_id=? AND id=?").run(owner,qa);
  await f.drain();assert.equal(f.calls.length,0);
  assert.equal(f.row().error,'changed');
});

test('one bounded repair reopens blind review before an owner sees the tradeoff',async t=>{
  let reviews=0;
  const f=await fixture(t,{answer:({stage})=>stage==='first' && reviews++===0 ?
    {...answers.first,blocker:'日期边界没有定义'}:undefined});
  f.service.create(input);await f.drain();
  assert.equal(f.row().stage,'decide');
  assert.equal(f.row().materials.length,2);
  assert.equal(f.row().decision.version,2);
  assert.equal(f.calls.filter(c=>c.stage==='repair').length,1);
  assert.ok(!f.calls.filter(c=>c.stage==='second').at(-1).prompt.includes('日期边界没有定义'));
  const old=f.row().decision;
  f.decide();await f.drain();
  const prior=f.row().room;
  const replaced=f.act('replace',{source:'changed',request:'本月看板另按 UTC 计算，覆盖过去 30 天。'});
  await f.drain();
  assert.equal(f.service.list().length,1);
  const current=f.service.list()[0];
  assert.equal(current.room,replaced.room);
  assert.equal(current.decision.previous.selection,1);
  assert.equal(current.granted,false);
  assert.throws(()=>f.service.act({kind:'decide',room:prior,version:old.workVersion,revision:old.revision,issue:old.issue,selection:1}),/changed/);
});

test('cancellation during an actual pending adapter call fences its late reply',async t=>{
  let release;
  const wait=new Promise(resolve=>{release=resolve;});
  let entered;
  const started=new Promise(resolve=>{entered=resolve;});
  const f=await fixture(t,{answer:async()=>{entered();await wait;}});
  f.service.create(input);
  const pending=f.service.next(f.signal);
  await started;
  assert.equal(await f.service.next(f.signal),false);
  f.act('cancel');release();await pending;
  assert.equal(f.row().stage,'cancelled');
  assert.deepEqual(f.row().materials,[]);
  assert.equal(f.db.prepare('SELECT state FROM execution_attempts').get().state,'stopped');
});

function invitedPanel(f) {
  const {people} = f.service.roster();
  return ['editor','channel_operator','reviewer'].map((role,i)=>{
    const member=f.delivery.team.resolveRecipient({role}).employeeId;
    const {id,version,kind}=people.find(p=>p.id===member);
    return {id,version,kind,focus:['product','experience','architecture'][i]};
  });
}

test('meeting perspectives and employee identity are separate from engineering handoff',async t=>{
  const f=await fixture(t);
  const panel=invitedPanel(f);
  f.service.create({...input,panel});
  await f.service.next(f.signal);
  await f.service.next(f.signal);
  assert.deepEqual(f.row().comparison.opinions,[],'do not expose the first seat in comparison data');
  await f.restart();
  await f.drain();
  assert.deepEqual(f.calls.slice(0,3).map(c=>c.actor),panel.map(p=>p.id));
  assert.match(f.calls[0].prompt,/本次讨论视角：产品策略/);
  assert.match(f.calls[1].prompt,/本次讨论视角：交互体验/);
  assert.match(f.calls[2].prompt,/本次讨论视角：技术架构/);
  assert.ok(f.calls.every(c=>!/独立 QA|独立研究员/.test(c.prompt)));
  assert.deepEqual(f.row().comparison.opinions.map(r=>[r.seat,r.choice]),[[1,0],[2,1]]);
  f.decide();await f.drain();
  assert.throws(()=>f.act('authorize',{revision:f.row().revision}),/discussion_only/);
  const result=await f.service.convert(conversion(f,f.row(),'engineering',project),()=>assert.fail('wrong route'));
  assert.ok(result.ticket);
  const engineer=f.delivery.team.resolveRecipient({role:'engineer'}).employeeId;
  assert.equal(f.db.prepare('SELECT employee_id FROM engineering_delivery').get().employee_id,engineer);
});

test('the panel cannot impersonate an employee or silently switch tools and replacement is atomic',async t=>{
  const f=await fixture(t);
  const panel=invitedPanel(f);
  const create=first=>f.service.create({...input,panel:[first,...panel.slice(1)]});
  assert.throws(()=>create(panel[1]),/duplicate_member/);
  assert.throws(()=>create({...panel[0],id:'missing'}),/member_unavailable/);
  assert.throws(()=>create({...panel[0],kind:'claude'}),/member_changed/);
  assert.throws(()=>create({...panel[0],version:panel[0].version+1}),/member_changed/);
  assert.throws(()=>create({...panel[0],focus:'arbitrary'}));
  const original=create(panel[0]);
  const bad=[panel[0],panel[0],panel[2]];
  assert.throws(()=>f.act('replace',{request,source:'bad',panel:bad}),/duplicate_member/);
  assert.equal(f.row().stage,'draft');
  const updated=f.act('replace',{request,source:'next-panel',panel:[panel[2],panel[1],panel[0]]});
  assert.notEqual(updated.room,original.room);
  assert.equal(f.service.list()[0].panel[0].id,panel[2].id);
  f.db.prepare("UPDATE employees SET status='suspended' WHERE id=? AND owner_id=?").run(panel[2].id,owner);
  await f.drain();
  assert.equal(f.service.list()[0].error,'changed');
  assert.equal(f.calls.length,0);
});

const thoughts={
  frame:{title:'为什么用户在第一次使用后就离开？',goal:'把一次性的试用变成用户愿意重复的行为。',assumptions:['用户知道怎样找到上次的成果。']},
  voice1:{insight:'先让人看到上次做到哪一步。',reason:'用户回来时需要找回上下文。',question:'用户最常在哪一步离开？'},
  voice2:{insight:'先验证是否有重复使用的场景。',reason:'一次性问题解决后，提醒也缺少价值。',question:'哪些需求会在一周内再次出现？'},
  voice3:{insight:'把结果保存为下次可继续的起点。',reason:'减少重复操作。',question:'什么值得保留？'},
  voice4:{insight:'关注反馈质量。',reason:'点击率无法证明用户获益。',question:'如何定义完成？'},
  challenge:{tension:'如果任务本身只需做一次，优化召回就解决不了问题。',alternative:'把周期性任务和偶发任务分开看，再决定是否需要提醒。'},
  synthesize:{takeaway:'先找到会反复发生的需求，再考虑用提醒找回用户。',directions:['首页提供「继续上次任务」入口','观察每周重复的使用场景'],unknowns:['用户回来后是否能找到上次的结果？','哪些任务天然只做一次？'],questions:['如果只面向周更作者呢？'],next:'找三位周更作者，回看他们上次从选题到交稿的过程。'},
};
// Workshop rooms (the default for new open discussions in the workbench) close after the blind voices.
thoughts.facilitate={board:{agreed:['重复需求是前提'],split:['先提醒还是先找场景'],verify:['周更作者占比'],next:'谁会每周回来？'},
  action:'close',reason:'观点已经足够整理',question:'谁会每周回来？',seats:[]};
thoughts.summary={...thoughts.synthesize,board:thoughts.facilitate.board};
for(const n of [1,2,3,4]) thoughts['reply'+n]={to:[1],point:'先从每周都要交稿的人看起。',reason:'他们的需求一定会重复。'};
const thoughtInput=f=>({source:'thought',subject:'idea',panel:invitedPanel(f),request:'产品试用后很少有人回来，怎么想这件事？'});
function conversion(f,row,kind,project) {
  return {room:row.room,revision:row.revision,version:row.version,kind,project,
    projectVersion:f.governance.status(owner).find(p=>p.id===project).version,
    title:'了解用户使用习惯',brief:'梳理并明确每周重复使用的场景。',criteria:'输出可验证的证据及建议。',confirmed:true,
    ...(kind==='lab'?{units:3}:{})};
}
async function discussionServer(f,t) {
  const {Operations}=await import('../dist/business/editorial/operations.js');
  const {IdeaExploration}=await import('../dist/business/lab/idea-exploration.js');
  for(const [id,dept,title] of [['lab-test','lab','用户研究'],['writing','operations','内容创作']]){
    f.add(id);
    f.db.prepare('UPDATE projects SET title=? WHERE id=?').run(title,id);
    f.db.prepare('INSERT OR REPLACE INTO project_department(owner_id,project_id,department) VALUES (?,?,?)').run(owner,id,dept);
  }
  const token='isolated-discussion';
  const server=controlServer(f.governance,{token,ownerId:owner,designWork:f.service,delivery:f.delivery,
    exploration:new IdeaExploration(f.db,f.governance),operations:new Operations(f.db,f.governance,owner,{})});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base='http://127.0.0.1:'+server.address().port;
  const post=async body=>{
    const response=await fetch(base+'/v1/designs/tickets',{method:'POST',headers:{Authorization:'Bearer '+token,
      'Content-Type':'application/json'},body:JSON.stringify(body)});
    return {status:response.status,...await response.json()};
  };
  return {token,base,post};
}

test('standalone ideas support real follow-ups and retain each round without creating a project or ticket',async t=>{
  const f=await fixture(t,{answer:({stage})=>thoughts[stage]});
  const data=thoughtInput(f);
  const {room}=f.service.create(data);
  assert.equal(f.service.create(data).room,room);
  const get=()=>f.service.list(undefined,room)[0];
  await f.service.next(f.signal);await f.restart();await f.drain();
  assert.equal(get().stage,'concluded',JSON.stringify(get()));
  assert.equal(get().project,null);
  assert.equal(get().rounds.length,1);
  assert.equal(f.calls.length,5);
  assert.ok(!f.calls[2].prompt.includes(thoughts.voice1.insight));
  assert.ok(f.calls[3].prompt.includes(thoughts.voice2.insight));
  assert.ok(f.calls[4].prompt.includes(thoughts.challenge.tension));
  assert.equal(f.service.list(project).length,0);
  assert.equal(f.governance.status(owner).length,1);
  assert.equal(f.count(),0);
  const {version,revision}=get();
  assert.throws(()=>f.service.act({room,version,kind:'authorize',revision}),/discussion_only/);
  const next={room,version,kind:'followup',message:'那只看每周更新的人呢？'};
  f.service.act(next);
  assert.throws(()=>f.service.act(next),/changed/);
  await f.drain();
  assert.equal(get().rounds.length,2);
  assert.equal(get().rounds[1].message,next.message);
  assert.notEqual(get().revision,revision);
  assert.ok(f.calls[5].prompt.includes(thoughts.synthesize.takeaway));
  assert.equal(f.count(),0);
});

test('owner confirms the exact discussion round into lab, editorial and engineering tickets once',async t=>{
  const f=await fixture(t,{answer:({stage})=>thoughts[stage]});
  const {post}=await discussionServer(f,t);
  const {room}=f.service.create({...thoughtInput(f),project});
  await f.drain();
  const row=f.service.list(project)[0];
  assert.equal(row.stage,'concluded');
  const research=conversion(f,row,'lab','lab-test');
  assert.equal((await post({...research,confirmed:false})).status,400);
  assert.equal((await post({...research,projectVersion:100})).status,409);
  assert.equal((await post({...research,kind:'engineering',units:undefined})).status,409);
  assert.equal((await post({...research,revision:'wrong'})).status,409);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM ideas').get().n,0);
  for(const [kind,id] of [['lab','lab-test'],['operations','writing'],['engineering',project]]){
    const payload=conversion(f,row,kind,id);
    const result=await post(payload);
    assert.equal(result.status,200,JSON.stringify(result));
    assert.ok(result.ticket);
    assert.equal((await post(payload)).ticket,result.ticket);
    assert.equal((await post({...payload,title:'changed'})).status,409);
  }
  const links=f.service.list(undefined,room)[0].linked;
  assert.equal(links.length,3);
  assert.equal(f.db.prepare('SELECT max_units FROM idea_explorations').get().max_units,3);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM operations_draft_jobs').get().n,1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM operations_publications').get().n,0);
  assert.equal(f.count(),1);
  assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('open discussion UI supports five perspectives, standalone notes and optional editorial handoff',{skip:!playwright},async t=>{
  const f=await fixture(t,{answer:({stage})=>thoughts[stage]});
  for (const [role,name,runtime] of [['editor','林晓','codex'],['channel_operator','方宁','claude'],['engineer','陈墨','dsh']]) {
    const {id,department,instructions,version}=f.delivery.team.resolveRecipient({role}).employee;
    f.delivery.team.save({id,department,instructions,role,expectedVersion:version,name,runtime});
  }
  const {token,base}=await discussionServer(f,t);
  const {chromium}=await import(playwright);
  const browser=await chromium.launch({executablePath:process.env.PERPETUA_BROWSER_EXECUTABLE});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1400,height:960}});
  page.setDefaultTimeout(5000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const out=process.env.PERPETUA_SCREENSHOT_DIR;
  const shot=async name=>{if(out)await page.screenshot({path:out+'/'+name+'.png',fullPage:true,animations:'disabled'});};
  const click=async name=>page.getByRole('button',{name,exact:true}).click();
  const refresh=async()=>page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  try{
    await page.goto(base+'/#/discussions');await page.locator('#token').fill(token);await click('连接');
    await page.getByText('想聊点什么？').waitFor();await shot('home');
    await page.getByRole('button',{name:/战略规划/}).click();
    assert.equal(await page.locator('#design-count').textContent(),'3 / 3','the strategy committee seats three by default');
    assert.match(await page.locator('#design-seats .rt-person').first().textContent(),/程远/);
    assert.match(await page.locator('#design-seats .rt-person').nth(1).textContent(),/周衡/,'the business lead takes the second seat');
    await shot('strategy-invite');
    await page.keyboard.press('Escape');
    await page.goto(base+'/#/business');
    await page.getByRole('button',{name:'交给运营部'}).waitFor();
    assert.match(await page.locator('#business-team').textContent(),/江屿/);
    await shot('business');
    await page.goto(base+'/#/secretary');
    await page.locator('#business-ledger').getByText(/投入与回报/).waitFor();
    await shot('ledger');
    await page.goto(base+'/#/discussions');
    await page.getByText('想聊点什么？').waitFor();
    await page.getByRole('button',{name:/打磨想法/}).click();
    await page.locator('#design-request').fill(thoughtInput(f).request);
    await click('增加一人');await click('增加一人');
    assert.equal(await page.locator('.meeting-seat').count(),5);
    assert.equal(await page.locator('#design-count').textContent(),'5 / 5','added seats are filled from the default team');
    await click('减少一人');await click('减少一人');
    assert.equal(await page.locator('#design-count').textContent(),'3 / 3');
    assert.equal(await page.locator('#design-confirm').isDisabled(),false,'no one has to be picked by hand');
    await shot('invite');await click('确认发起讨论');
    await page.locator('.open-room').waitFor();
    await f.drain();await refresh();await page.locator('.thought-outcome').waitFor();
    assert.equal(f.count(),0);await shot('thought');
    await page.setViewportSize({width:375,height:812});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await shot('thought-phone');
    await page.setViewportSize({width:1400,height:960});
    await page.locator('.followup-form textarea').fill('再看看回访的动机');
    await click('继续讨论');await page.locator('.round-input').waitFor();
    await f.drain();await refresh();await click('转为工单');
    await click('写稿 内容创作部');
    await page.locator('#convert-project').selectOption('writing');
    if(out)await page.screenshot({path:out+'/convert.png'});await click('返回讨论');
    assert.equal(f.service.list()[0].linked.length,0);
    await click('转为工单');await click('写稿 内容创作部');
    await page.locator('#convert-project').selectOption('writing');await click('确认创建工单');
    await page.locator('.meeting-links a').first().waitFor();
    assert.equal(f.service.list()[0].linked[0].kind,'operations');
    assert.deepEqual(errors,[]);
  }catch(error){
    await shot('thought-problem');console.log(errors,await page.locator('body').innerText().then(s=>s.slice(-750)));throw error;
  }
});

test('two to five participants, optional projects and typed perspectives keep their scopes',async t=>{
  const f=await fixture(t,{answer:({stage})=>thoughts[stage]});
  const seats=f.service.roster().people.map(({id,kind,version})=>({id,kind,version,focus:'reader'}));
  for(const [index,subject] of ['idea','upkeep','content','growth','product'].entries()){
    const n=2+index%4, panel=seats.slice(0,n);
    const {room}=f.service.create({subject,panel,project:index%2 ? project:null,source:'scope-'+subject,
      request:'想试试',calls:n+2});
    const before=f.calls.length;
    await f.drain();
    const [row]=f.service.list(undefined,room);
    assert.equal(row.stage,'concluded');
    assert.equal(row.rounds[0].voices.length,n-1);
    assert.equal(f.calls.length-before,n+2);
    assert.ok(f.calls[before].prompt.includes('读者视角'));
    assert.ok(!f.calls[before].prompt.includes('选项 A'));
    assert.equal(f.service.list(project,room).length,index%2);
    assert.equal(new DesignWork({...f.config,owner:'other'}).list(undefined,room).length,0);
  }
  assert.equal(f.count(),0);
});

test('failed lab admission rolls back its captured idea and a new round rejects an old conversion',async t=>{
  const f=await fixture(t,{answer:({stage})=>thoughts[stage]});
  const {post}=await discussionServer(f,t);
  const {room}=f.service.create(thoughtInput(f));
  await f.drain();
  const row=f.service.list(undefined,room)[0];
  const payload=conversion(f,row,'lab','lab-test');
  f.db.prepare("UPDATE employees SET status='suspended' WHERE id=?").run(f.delivery.team.resolveRecipient({role:'researcher'}).employeeId);
  assert.equal((await post(payload)).status,409);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM ideas').get().n,0);
  f.service.act({kind:'followup',room,version:row.version,message:'再考虑操作成本。'});
  assert.equal((await post(conversion(f,row,'operations','writing'))).status,409);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM discussion_handoffs').get().n,0);
});

test('a cancelled source cannot commit an engineering ticket after placement',async t=>{
  const f=await fixture(t,{answer:({stage})=>thoughts[stage],beforeDispatch:f=>f.act('cancel')});
  const {post}=await discussionServer(f,t);
  f.service.create({...thoughtInput(f),project});
  await f.drain();
  assert.equal((await post(conversion(f,f.row(),'engineering',project))).status,409);
  assert.equal(f.count(),0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM tickets').get().n,0);
});

test('standalone comparison still requires two independent reviewers before conversion',async t=>{
  const f=await fixture(t);
  const {room}=f.service.create({...input,project:null,panel:invitedPanel(f)});
  await f.drain();
  const [row]=f.service.list(undefined,room);
  assert.equal(row.stage,'decide');
  await assert.rejects(f.service.convert(conversion(f,row,'engineering',project),()=>assert.fail()),/design_changed/);
  f.service.act({kind:'decide',room,version:row.version,revision:row.revision,issue:row.decision.issue,selection:1});
  await f.drain();
  assert.equal(f.service.list(undefined,room)[0].stage,'ready');
  assert.equal(f.count(),0);
});

test('secretary invitation seats named people and replays the five-person discussion without new model calls',{skip:!playwright},async t=>{
  const f=await fixture(t,{answer:({stage})=>thoughts[stage]});
  for(const [role,name,runtime] of [['editor','林晓','codex'],['channel_operator','方宁','claude'],['engineer','陈墨','dsh'],
    ['researcher','阿禾','codex'],['qa','小乔','claude']]) {
    const {id,department,instructions,version}=f.delivery.team.resolveRecipient({role}).employee;
    f.delivery.team.save({id,department,instructions,role,expectedVersion:version,name,runtime});
  }
  const {token,base}=await discussionServer(f,t);
  const {chromium}=await import(playwright);
  const browser=await chromium.launch({executablePath:process.env.PERPETUA_BROWSER_EXECUTABLE});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1360,height:910}});
  page.setDefaultTimeout(6000);
  const errors=[],writes=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',req=>{if(req.method()==='POST')writes.push(new URL(req.url()).pathname);});
  const out=process.env.PERPETUA_SCREENSHOT_DIR;
  const shot=async name=>{if(out)await page.screenshot({path:out+'/'+name+'.png',animations:'disabled'});};
  const click=async name=>page.getByRole('button',{name,exact:true}).click();
  const text=page.locator('#secretary-text');
  try{
    await page.goto(base+'/#/secretary');await page.locator('#token').fill(token);await click('连接');
    const matching=await page.evaluate(()=>{
      const roster=['林晓','林晓','小乔','方宁'].map((name,id)=>({name,id:String(id),kind:'codex'}));
      const draft=window.Roundtable.invitation('开个研讨会，邀请林晓、小乔，讨论方宁的产品建议',roster,[]);
      return [draft.people.map(p=>p.name),draft.ambiguities,draft.topic];
    });
    assert.deepEqual(matching,[['小乔'],['林晓'],'方宁的产品建议']);
    await text.fill('怎么开个研讨会？');assert.equal(await page.locator('#rt-invite-preview').isHidden(),true);
    await text.fill('今天先不开会，邀请林晓的事以后再说');assert.equal(await page.locator('#rt-invite-preview').isHidden(),true);
    await text.fill('开个研讨会，邀请林晓、陌生人出席');
    await text.press('Enter');
    await page.locator('#rt-invitation').getByText(/陌生人/).waitFor();
    assert.equal(await page.locator('#design-confirm').isDisabled(),true);
    await page.keyboard.press('Escape');
    assert.match(await text.inputValue(),/陌生人/);
    await text.fill('开个研讨会，聊聊首页改版');
    await text.press('Enter');
    await page.locator('#design-dialog').waitFor();
    assert.equal(await page.locator('#design-confirm').isDisabled(),false,'no names needed: the default team is seated');
    assert.equal(await page.locator('#design-count').textContent(),'3 / 3');
    await page.keyboard.press('Escape');
    const request='开个研讨会，邀请方宁、林晓、陈墨、阿禾、小乔出席，林晓主持，聊聊产品试用后为什么用户很少回来。';
    await text.fill(request);
    await page.locator('#rt-invite-preview').waitFor();
    await shot('secretary');
    await text.press('Enter');
    await page.locator('#design-dialog').waitFor();
    assert.equal(await page.locator('#design-seats .rt-person').count(),5);
    assert.match(await page.locator('#design-seats .rt-person').first().textContent(),/林晓/);
    assert.equal(await page.locator('#design-project').inputValue(),'');
    assert.equal(await page.locator('#design-subject').inputValue(),'product');
    assert.deepEqual(writes,[]);
    assert.equal(f.calls.length,0);
    await shot('five-invite');
    assert.equal(await page.locator('#design-request').inputValue(),'产品试用后为什么用户很少回来。');
    const from=page.locator('#design-seats .rt-person').nth(1),to=page.locator('#design-seats .rt-person').nth(2);
    await from.dragTo(to);
    assert.match(await to.textContent(),/方宁/);
    await to.dragTo(from);
    assert.match(await from.textContent(),/方宁/);
    await click('确认发起讨论');
    await page.locator('.rt-stage').waitFor();
    assert.deepEqual(writes,['/v1/designs']);
    assert.equal(f.service.list()[0].members.length,5);
    await f.service.next(f.signal);
    await page.locator('.rt-bubble').getByText(thoughts.frame.goal).waitFor();
    await f.drain();
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await page.locator('.thought-outcome').waitFor();
    const stage=page.locator('.rt-stage');
    assert.equal(await stage.locator('.rt-person').count(),5);
    assert.equal(f.calls.length,7);
    await stage.getByRole('button',{name:'方宁',exact:true}).click();
    await stage.getByText(thoughts.voice1.insight,{exact:true}).waitFor();
    await shot('five');
    await click('回放讨论');
    await stage.getByText(thoughts.frame.goal).waitFor();
    await click('暂停回放');
    await click('下一条观点');
    await stage.getByText(thoughts.voice1.insight,{exact:true}).waitFor();
    await page.setViewportSize({width:375,height:812});
    await stage.getByRole('button',{name:'小乔',exact:true}).click();
    await stage.getByText(thoughts.voice4.insight,{exact:true}).waitFor();
    await shot('five-mobile');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    assert.equal(f.calls.length,7);
    assert.deepEqual(writes,['/v1/designs']);
    assert.deepEqual(errors,[]);
  }catch(error){await shot('five-problem');console.log(errors,await page.locator('body').innerText().then(x=>x.slice(-600)));throw error;}
});

test('workshop floor in the workbench: note, whiteboard, clarification, owner call, plan review, Markdown and phone tabs',{skip:!playwright},async t=>{
  const hosts=[
    {...thoughts.facilitate,action:'call',seats:[1,3],question:'方宁和阿禾，先建项目还是先试用？',reason:'两人意见相反'},
    {...thoughts.facilitate,action:'ask',question:'目标用户是谁？',reason:'缺少只有你知道的信息'},
    thoughts.facilitate,
  ];
  const plan={title:'先试后建的首次体验',goal:'让第一次试用的人愿意第二次回来。',scope:'只改首次体验。',tradeoffs:['先试后建降低门槛'],
    steps:['首次直接试用','第二次打开提示建项目'],risks:['提示被忽略'],validation:['访谈三位周更作者'],open:[],basis:['阿禾的公开回应'],confirmed:['先看周更作者']};
  const f=await fixture(t,{answer:({stage,prompt})=>stage==='facilitate'?hosts.shift()??thoughts.facilitate
    :stage==='compose'?plan:stage.startsWith('audit')?{accepted:true,issues:[],reason:'可以执行'}
    :stage==='summary' && prompt.includes('决策复盘')?{...thoughts.summary,takeaway:'先试后建有效',lessons:[{seat:0,text:'提示要等第二次打开'}]}:thoughts[stage]});
  for(const [role,name,runtime] of [['editor','林晓','codex'],['channel_operator','方宁','claude'],['engineer','陈墨','dsh'],
    ['researcher','阿禾','codex'],['qa','小乔','claude']]) {
    const {id,department,instructions,version}=f.delivery.team.resolveRecipient({role}).employee;
    f.delivery.team.save({id,department,instructions,role,expectedVersion:version,name,runtime});
  }
  const {token,base}=await discussionServer(f,t);
  const people=f.service.roster().people;
  const panel=['林晓','方宁','陈墨','阿禾','小乔'].map((name,i)=>{const p=people.find(x=>x.name===name);
    return {id:p.id,version:p.version,kind:p.kind,focus:['product','experience','architecture','growth','evidence'][i]};});
  const {room}=f.service.create({source:'ws-ui',subject:'product',panel,request:'试用后很少有人回来，怎么办？',rounds:3,calls:16});
  await f.service.next(f.signal);await f.service.next(f.signal);
  const {chromium}=await import(playwright);
  const browser=await chromium.launch({executablePath:process.env.PERPETUA_BROWSER_EXECUTABLE});
  t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:1360,height:960},acceptDownloads:true});
  const page=await context.newPage();
  page.setDefaultTimeout(6000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const out=process.env.PERPETUA_SCREENSHOT_DIR;
  const shot=async name=>{if(out)await page.screenshot({path:out+'/'+name+'.png',fullPage:true,animations:'disabled'});};
  const click=async name=>page.getByRole('button',{name,exact:true}).click();
  const refresh=async()=>page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  const get=()=>f.service.list(undefined,room)[0];
  try{
    await page.goto(base+'/#/discussions/'+room);await page.locator('#token').fill(token);await click('连接');
    await page.locator('.ws-live').waitFor();
    await page.locator('.ws-board').getByText('独立发言收齐后').waitFor();
    await page.locator('.ws-live textarea').fill('先看周更作者');
    await click('插话');
    await page.locator('.ws-record li[data-kind="note"]').getByText('先看周更作者').waitFor({state:'attached'});
    assert.equal(await page.locator('.ws-live textarea').inputValue(),'','a sent note leaves the field empty');
    await f.drain();await refresh();
    await page.locator('.ws-ask').getByText('目标用户是谁？').waitFor();
    assert.equal(get().stage,'clarify');
    await page.locator('.ws-board').getByText('先提醒还是先找场景').waitFor();
    assert.match(await page.locator('.ws-board-head').textContent(),/获邀 方宁、阿禾/);
    const calls=f.calls.length;
    assert.ok(f.calls.find(c=>c.stage==='reply1').prompt.includes('先看周更作者'));
    assert.equal(f.calls.filter(c=>c.stage==='reply2'||c.stage==='reply4').length,0);
    await shot('workshop-clarify');
    await page.locator('.ws-seats').getByRole('button',{name:'陈墨'}).click();
    await page.locator('.ws-live textarea').fill('陈墨，周更作者第一次会建项目吗？');
    await click('点名回应');
    await page.locator('.ws-record li[data-kind="called"]').waitFor({state:'attached'});
    assert.equal(get().stage,'reply2');
    assert.equal(f.calls.length,calls);
    await f.drain();await refresh();
    await page.locator('.thought-outcome').waitFor();
    assert.deepEqual(f.calls.slice(calls).map(c=>c.stage),['reply2','facilitate','summary']);
    assert.ok(f.calls[calls].prompt.includes('周更作者第一次会建项目吗'));
    await page.locator('.ws-record-box summary').click();
    await page.locator('.ws-refs button').first().click();
    await shot('workshop-concluded');
    const planKind=page.locator('.ws-plan-form select');
    await planKind.selectOption('rfc');
    assert.equal(await page.locator('.ws-second input').isChecked(),true,'an RFC gets a second reviewer by default');
    await planKind.selectOption('product');
    assert.equal(await page.locator('.ws-second input').isChecked(),false);
    await click('写详细方案');
    await page.locator('.ws-plan').waitFor();
    await f.drain();await refresh();
    await page.locator('.ws-plan').getByText('复核通过，待你确认').waitFor();
    assert.equal(await page.locator('.ws-audit').count(),1,'one designated reviewer');
    const [download]=await Promise.all([page.waitForEvent('download'),click('导出 Markdown')]);
    const {readFile}=await import('node:fs/promises');
    const markdown=await readFile(await download.path(),'utf8');
    assert.match(markdown,/^# 先试后建的首次体验/);
    assert.match(markdown,/## 已确认事项\n\n- 先看周更作者/);
    await click('确认此版');await page.locator('#approval').getByRole('button',{name:'确认执行'}).click();
    await page.locator('.ws-plan').getByText('已确认',{exact:true}).waitFor();
    await page.locator('.ws-plan').getByText(/^复盘日 /).waitFor();
    assert.equal(await page.getByRole('button',{name:'提前复盘'}).count(),1);
    await click('提前复盘');await page.locator('#approval').getByRole('button',{name:'确认执行'}).click();
    for(let i=0;i<100 && get().rounds.length<2;i++) await new Promise(r=>setTimeout(r,30));
    assert.equal(get().rounds.length,2,'the review opened a new round');
    await f.drain();await refresh();
    const lesson=page.locator('.ws-lesson').filter({hasText:'提示要等第二次打开'});
    await lesson.getByText('未确认，只作参考').waitFor();
    await lesson.getByRole('button',{name:'确认'}).click();
    await lesson.getByText('你已确认').waitFor();
    await page.locator('.ws-plan').getByText('复盘结论 · 先试后建有效').waitFor();
    await shot('workshop-plan');
    await page.setViewportSize({width:375,height:812});
    await page.locator('.ws-tabs').getByRole('tab',{name:'白板'}).click();
    assert.equal(await page.locator('.ws-board').isVisible(),true);
    assert.equal(await page.locator('.ws-pane[data-pane="table"]').isVisible(),false);
    await shot('workshop-phone-board');
    await page.locator('.ws-tabs').getByRole('tab',{name:'方案'}).click();
    assert.equal(await page.locator('.ws-plan').isVisible(),true);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await shot('workshop-phone-plan');
    assert.equal(f.count(),0);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM tickets').get().n,0);
    assert.deepEqual(errors,[]);
  }catch(error){await shot('workshop-problem');console.log(errors,await page.locator('body').innerText().then(x=>x.slice(-900)));throw error;}
});

test('a product handed to 运营部 still takes an engineering ticket, and its meetings bill 运营部',async t=>{
  const f=await fixture(t,{answer:({stage})=>thoughts[stage]});
  const {post}=await discussionServer(f,t);
  const version=f.governance.status(owner).find(p=>p.id===project).version;
  assert.equal(f.governance.command(owner,{version:1,type:'RecordProjectDirective',projectId:project,commandId:'to-business',
    expectedVersion:version,payload:{kind:'handover',payload:{department:'business'}}}).verdict,'allow');
  const {room}=f.service.create({...thoughtInput(f),project,source:'business-room'});
  await f.drain();
  const row=f.service.list(undefined,room)[0];
  assert.equal(row.stage,'concluded');
  assert.ok(f.db.prepare("SELECT count(*) AS n FROM department_calls WHERE role='business.design'").get().n>0);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM department_calls WHERE role='engineering.design'").get().n,0);
  const result=await post(conversion(f,row,'engineering',project));
  assert.equal(result.status,200,JSON.stringify(result));
  assert.ok(result.ticket);
  assert.equal(f.count(),1);
});

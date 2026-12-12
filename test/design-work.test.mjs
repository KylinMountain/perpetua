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
    f.config={db,owner,governance,team:delivery.team,now:()=>f.now,agent:()=>({kind:'codex',bin:'fixture'}),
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
  const shot=async name=>{if(out)await page.screenshot({path:out+'/'+name+'.png',fullPage:true});};
  const refresh=async()=>page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  const click=async name=>page.getByRole('button',{name,exact:true}).click();
  try {
    await page.goto(base+'/#/secretary');
    await page.locator('#token').fill(token);
    await click('连接');
    await page.locator('#secretary-text').fill(request);
    await click('方案协商');
    assert.equal(await page.locator('#design-request').inputValue(),request);
    await page.locator('#design-project').selectOption(project);
    await shot('intake');
    await click('确认发起协商');
    await page.locator('.proposal-track').waitFor();
    await f.drain();await refresh();
    await click('比较方案并选择');
    await page.getByRole('radio',{name:/最近 30 天/}).check();
    await shot('choice');
    await page.getByRole('button',{name:/确认选择/}).click();
    await page.locator('.proposal-track').getByText('负责人修订',{exact:true}).waitFor();
    await f.drain();await refresh();
    await page.getByText('复核通过',{exact:true}).waitFor();
    await page.getByText('查看方案与评审记录',{exact:true}).click();
    await shot('ready');
    assert.equal(f.count(),0);
    await click('审核并授权实施');
    await page.locator('#approval button[value="apply"]').click();
    await page.getByText('等待交接',{exact:true}).waitFor();
    await f.drain();await refresh();
    await page.getByRole('link',{name:/查看工单 /}).first().waitFor();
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

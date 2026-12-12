import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewServer } from '../scripts/decision-preview.mjs';

test('owner preview restricts commands and scopes, replays safely and fences revisions', async t => {
  const {url, token, close, store, room, owner, proposal, revision, issue} = await previewServer();
  t.after(close);
  const headers = {Authorization:'Bearer ' + token,'Content-Type':'application/json'};
  const inbox = async () => (await (await fetch(url + '/v1/inbox',{headers})).json()).decisionPreview;
  const [card] = await inbox();
  const choice = {key:card.key, revision, issue, selection:0};
  const submit = async (changes={}, auth=headers) => (await fetch(url + '/v1/secretary/decision-preview',
    {method:'POST',headers:auth,body:JSON.stringify({...choice,...changes})})).status;
  assert.equal(await submit({}, {}),401);
  assert.equal(await submit({actor:owner}),400);
  assert.equal(await submit({kind:'authorizeImplementation'}),400);
  assert.equal(await submit({key:'f'.repeat(64)}),409);
  assert.equal(await submit({issue:'f'.repeat(64)}),409);
  assert.equal(await submit({selection:2}),400);
  assert.equal(await submit(),200);
  assert.equal(await submit(),200);
  assert.equal(await submit({selection:1}),409);
  assert.equal((await inbox())[0].selected,0);
  assert.equal(store.get(room,owner).authorization,undefined);
  store.apply(room,'小林','v2',{kind:'revise',revision,proposal:{...proposal,artifact:'b'.repeat(64)},appliedChoice:0});
  assert.equal(await submit(),409);
  const [updated] = await inbox();
  assert.equal(updated.phase,'verification');
  store.apply(room,'阿禾','reject',{kind:'verify',revision:updated.revision,accepted:false,evidence:'未保留搜索'});
  assert.equal((await inbox())[0].rejection,'未保留搜索');
  store.apply(room,'小林','reopen',{kind:'revise',revision:updated.revision,proposal:{...proposal,terms:{...proposal.terms,scope:'全站'}}});
  assert.deepEqual(await inbox(),[]);
  const reopened = store.get(room,owner);
  for (const [index, actor] of reopened.reviewers.entries()) {
    store.apply(room,actor,'new-review-'+index,{kind:'review',revision:reopened.revision,choice:index,evidence:'review '+index});
  }
  store.apply(room,'阿禾','new-rebut',{kind:'rebut',revision:reopened.revision,evidence:'new scope'});
  store.apply(room,'小林','new-ask',{kind:'closeDiscussion',revision:reopened.revision,evidence:'scope changed',escalation:card.escalation});
  const [replacement] = await inbox();
  assert.equal(replacement.version,3);
  assert.equal(replacement.selected,undefined);
  assert.equal(replacement.previous.selection,0);
  assert.equal(replacement.previous.terms.scope,proposal.terms.scope);
  assert.equal(await submit(),409);
});

const playwright = process.env.PERPETUA_PLAYWRIGHT_MODULE;
test('owner compares evidence on desktop and confirms once on a phone', {skip:!playwright}, async t => {
  const {chromium} = await import(playwright);
  const {url,token,close,store,room,owner} = await previewServer();
  t.after(close);
  const browser = await chromium.launch({executablePath:process.env.PERPETUA_BROWSER_EXECUTABLE});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(5000);
  await page.goto(url + '/#/secretary');
  await page.locator('#token').fill(token);
  await page.getByRole('button',{name:'连接',exact:true}).click();
  await page.getByRole('button',{name:'待你决定 · 1'}).click();
  const dialog = page.getByRole('dialog');
  const submit = dialog.getByRole('button',{name:/确认选择/});
  assert.ok(await submit.isDisabled());
  if (process.env.PERPETUA_SCREENSHOT_DIR) await page.screenshot({path:process.env.PERPETUA_SCREENSHOT_DIR + '/desktop.png'});
  await dialog.locator('summary').click();
  await dialog.getByText(/需要先记得关键词/).waitFor();
  await page.setViewportSize({width:375,height:812});
  await dialog.getByRole('radio',{name:/最近 30 天/}).check();
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  if (process.env.PERPETUA_SCREENSHOT_DIR) await page.screenshot({path:process.env.PERPETUA_SCREENSHOT_DIR + '/phone.png'});
  await submit.click();
  await dialog.getByText('已选「最近 30 天」',{exact:true}).waitFor();
  assert.equal(store.get(room,owner).decision.choice,1);
  assert.equal(store.get(room,owner).authorization,undefined);
  await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'方案进展'}).waitFor();
  assert.deepEqual(errors,[]);
});

test('regular secretary keeps drafts, jumps to a real report and exposes no preview write endpoint', {skip:!playwright}, async t => {
  const {chromium} = await import(playwright);
  const {Storage} = await import('../dist/core/storage.js');
  const {Governance} = await import('../dist/core/governance.js');
  const {controlServer} = await import('../dist/core/control.js');
  const {once} = await import('node:events');
  const storage = await Storage.open(':memory:');
  const governance = new Governance(storage);
  const token = 'decision-jump-fixture';
  const server = controlServer(governance,{ownerId:'owner',token});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); storage.close(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const headers = {Authorization:'Bearer ' + token,'Content-Type':'application/json'};
  assert.equal((await fetch(url + '/v1/secretary/decision-preview',{method:'POST',headers,body:'{}'})).status,404);
  const browser = await chromium.launch({executablePath:process.env.PERPETUA_BROWSER_EXECUTABLE});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const writes = [];
  page.on('request', request => { if (request.method() === 'POST') writes.push(request.url()); });
  await page.route('**/v1/secretary/messages', route => route.fulfill({json:{messages:[]}}));
  await page.goto(url + '/#/secretary');
  await page.locator('#token').fill(token);
  await page.locator('#connect button').click();
  await page.getByRole('button',{name:'记想法'}).click();
  const text = page.locator('#secretary-text');
  assert.equal(await text.inputValue(),'帮我记一个想法：');
  await text.fill('手写草稿');
  await page.getByRole('button',{name:'查进度'}).click();
  assert.equal(await text.inputValue(),'手写草稿');
  for (const command of [
    { type:'CreateProject', payload:{title:'测试项目', workspace:'/fixture'} },
    { type:'ActivateCharter', expectedVersion:1, payload:{purpose:'Test the workbench',reportIntervalMs:5000} },
  ]) assert.equal(governance.command('owner',{version:1,commandId:command.type,projectId:'garden',...command}).verdict,'allow');
  const createdAt = Date.now();
  assert.equal(governance.reportFromDepartment('owner',{projectId:'garden',department:'engineering',reportId:'choose',
    factKey:'next-step',causationId:'cycle',createdAt,kind:'decision',urgency:'now',summary:'决定下一步',evidenceRefs:[],
    decision:{options:[{id:'repair',label:'先修复',cost:'一天',consequence:'完成修复'},
      {id:'review',label:'先核查',cost:'半天',consequence:'确认原因'}],recommendedOptionId:'repair',
      expiresAt:createdAt+900000,safeDefault:'defer'}}).status,'recorded');
  assert.equal(governance.reportFromDepartment('owner',{projectId:'garden',department:'engineering',reportId:'urgent',
    factKey:'urgent-step',causationId:'cycle2',createdAt:createdAt+1,kind:'decision',urgency:'now',summary:'优先确认范围',evidenceRefs:[],
    decision:{options:[{id:'all',label:'全部',cost:'一天',consequence:'覆盖全部'},
      {id:'some',label:'部分',cost:'半天',consequence:'限于本周'}],recommendedOptionId:'some',
      expiresAt:createdAt+300000,safeDefault:'defer'}}).status,'recorded');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.getByRole('button',{name:'待你决定 · 2'}).click();
  const first = page.locator('#decision-list .choice-jump').first();
  assert.match(await first.innerText(),/优先确认范围/);
  await first.click();
  assert.ok(await page.locator('#secretary-feed .decision').filter({hasText:'优先确认范围'}).evaluate(el => document.activeElement === el));
  assert.equal(await text.inputValue(),'手写草稿');
  assert.deepEqual(writes,[]);
});

test('only the isolated project can advance a sample, with an exact sequence and no authority',async t => {
  const {url,token,close,project,store,room,owner} = await previewServer();
  t.after(close);
  const endpoint = url + '/v1/secretary/decision-preview';
  const headers = {Authorization:'Bearer ' + token,'Content-Type':'application/json'};
  const get = async () => (await (await fetch(endpoint+'?project='+project,{headers})).json()).timelines[0];
  const post = (path,data) => fetch(endpoint+path,{method:'POST',headers,body:JSON.stringify(data)});
  assert.equal((await fetch(endpoint+'?project='+project)).status,401);
  assert.equal((await fetch(endpoint+'?project=unregistered',{headers})).status,404);
  const {key,sequence,revision} = await get();
  assert.equal((await post('/simulate',{key,sequence})).status,409);
  const issue = store.get(room,owner).issue;
  assert.equal((await post('',{key,revision,issue,selection:0})).status,200);
  const first = {key,sequence:(await get()).sequence};
  assert.equal((await post('/simulate',{...first,actor:'小林'})).status,400);
  assert.equal((await post('/simulate',first)).status,200);
  assert.equal((await post('/simulate',first)).status,409);
  const second = await get();
  assert.equal(second.phase,'revising');
  assert.equal(second.version,2);
  assert.equal(second.verificationCount,0);
  assert.equal((await post('/simulate',{key,sequence:second.sequence})).status,200);
  const final = await get();
  assert.equal(final.version,3);
  assert.equal(final.phase,'ready');
  assert.equal(final.authorized,false);
  assert.equal(final.choice,'最近 7 天');
  assert.equal(final.verificationCount,2);
  assert.equal(final.history.filter(item => item.kind==='decide').length,1);
  assert.equal(final.history.filter(item => item.kind==='reject').length,1);
});

test('project timeline follows an owner choice through rejection, correction and verification', {skip:!playwright}, async t => {
  const {chromium} = await import(playwright);
  const {url,token,close} = await previewServer();
  t.after(close);
  const browser = await chromium.launch({executablePath:process.env.PERPETUA_BROWSER_EXECUTABLE});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:1360,height:960}});
  const errors = [];
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(5000);
  await page.goto(url + '/#/secretary');
  await page.locator('#token').fill(token);
  await page.locator('#connect button').click();
  await page.getByRole('button',{name:'待你决定 · 1'}).click();
  await page.getByRole('link',{name:/查看项目协商记录/}).click();
  const track = page.locator('.proposal-track');
  await track.locator('summary').click();
  await track.getByText('阿禾 · 补充证据').waitFor();
  await track.getByRole('button',{name:'比较两个方案'}).click();
  await page.getByRole('radio',{name:/最近 30 天/}).check();
  await page.getByRole('button',{name:/确认选择/}).click();
  await track.getByRole('button',{name:'模拟修订与复核'}).click();
  await track.getByText('复核退回',{exact:true}).waitFor();
  assert.equal(await page.locator('#secretary-count').isHidden(),true);
  const out = process.env.PERPETUA_SCREENSHOT_DIR;
  if (out) await page.screenshot({path:out+'/revision.png',fullPage:true});
  await page.setViewportSize({width:375,height:812});
  await track.getByRole('button',{name:'模拟修正并重新复核'}).click();
  await track.getByText('复核通过',{exact:true}).waitFor();
  await track.getByText('你的选择 · 最近 30 天').waitFor();
  assert.ok(await track.locator('details').evaluate(el=>el.open));
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth));
  if (out) await page.screenshot({path:out+'/verified.png',fullPage:true});
  await page.reload();
  await page.locator('#token').fill(token);
  await page.locator('#connect button').click();
  await track.getByText('复核通过',{exact:true}).waitFor();
  await track.locator('summary').click();
  assert.equal(await track.locator('[data-kind=decide]').count(),1);
  assert.deepEqual(errors,[]);
});

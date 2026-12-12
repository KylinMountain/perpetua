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
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.getByRole('button',{name:'待你决定 · 1'}).click();
  await page.getByRole('button',{name:/决定下一步/}).click();
  assert.ok(await page.locator('#secretary-feed .decision').evaluate(el => document.activeElement === el));
  assert.equal(await text.inputValue(),'手写草稿');
  assert.deepEqual(writes,[]);
});

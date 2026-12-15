import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { Operations } from '../dist/business/editorial/operations.js';
import { Storage } from '../dist/core/storage.js';
const playwrightModule=process.env.PERPETUA_PLAYWRIGHT_MODULE;

test('publication lane distinguishes verified linkage, owner confirmation and an uploaded draft', async t => {
  const storage=await Storage.open(':memory:');
  t.after(()=>storage.close());
  const now=Date.parse('2026-12-09T01:00:00Z');
  const kernel=new Governance(storage,{now:()=>now});
  const operations=new Operations(storage.db,kernel,'owner',{now:()=>now});
  const draft=storage.db.prepare("INSERT INTO operations_drafts(owner_id,project_id,directive_id,report_id,option_id,state,directory,started_at,finished_at,detail) VALUES ('owner','wechat',?,'source',?,'written','/fixture',?,?,?)");
  const upload=storage.db.prepare("INSERT INTO operations_publications(owner_id,draft_id,project_id,report_id,state,media_id,created_at,finished_at) VALUES ('owner',?,'wechat',?,'published',?,?,?)");
  draft.run('confirmed-before-recent','old-choice',now-100000,now-100000,'已确认但还没指标');
  upload.run('confirmed-before-recent','confirmed-report','confirmed-media',now-10,now-10);
  for(let i=0;i<21;i++) draft.run('newer-'+i,'new-option-'+i,now+i,now+i,'仅写完或尚未发布');
  upload.run('newer-20','upload-only-report','unconfirmed-media',now,now);
  const linked='linked-article';
  draft.run(linked,'verified-choice',now-100000,now-100000,'仅凭据已发表');
  upload.run(linked,'linked-report','real-media',now-10,now-10);
  storage.db.prepare("INSERT INTO draft_approvals VALUES ('owner','linked-report','fixture-publication-digest',NULL)").run();
  assert.deepEqual(operations.overview().confirmedPublications,[],'upload alone is not public');
  assert.equal(operations.confirmPublication({draftId:'confirmed-before-recent'}),true);
  assert.equal(operations.followup.link({
    projectId:'wechat',draftId:linked,accountId:'demo-account',articleId:'99888777_1',publishedAt:now,cohort:'demo',
    evidence:{kind:'manual',reference:'owner-confirmation:test',receipt:{accountId:'demo-account',articleId:'99888777_1',mediaId:'real-media',publishedAt:now,note:'Checked fixture evidence against the intended article.'}}
  }),true);
  assert.equal(operations.confirmPublication({draftId:linked}),true,'idempotent for already-linked articles');
  const overview=operations.overview();
  assert.ok(!overview.drafts.some(d=>d.directiveId==='confirmed-before-recent'));
  const rows=overview.confirmedPublications.map(r=>({...r})).sort((a,b)=>a.draftId.localeCompare(b.draftId));
  assert.deepEqual(rows,[
    {draftId:'confirmed-before-recent',confirmedAt:now,publishedAt:null,title:'已确认但还没指标',articleId:null,accountId:null},
    {draftId:linked,confirmedAt:null,publishedAt:now,title:'仅凭据已发表',articleId:'99888777_1',accountId:'demo-account'},
  ]);
});

test('owner-confirmed WeChat drafts appear in Published without read metrics', {skip: !playwrightModule}, async t => {
  const {chromium}=await import(playwrightModule);
  const storage=await Storage.open(':memory:');
  const token='published-lane-test';
  const server=controlServer(new Governance(storage),{ownerId:'owner',token});
  const browser=await chromium.launch({executablePath:process.env.PERPETUA_BROWSER_EXECUTABLE});
  server.listen(0,'127.0.0.1');
  t.after(async()=>{await browser.close();await new Promise(resolve=>server.close(resolve));storage.close();});
  await once(server,'listening');
  const page=await browser.newPage();
  page.setDefaultTimeout(8000);
  const active = [['revising','改稿中'], ['uploading_draft','上传草稿中'], ['unrecognized','上传状态待核对']];
  await page.route('**/v1/operations',route=>route.fulfill({json:{
    drafts:[{directiveId:'upload-only',reportId:'chosen',optionId:'article',detail:'仅上传草稿箱',state:'written',status:'in_review'},
      ...active.map(([phase]) => ({directiveId:phase,detail:'演示文章',state:'written',status:'in_progress'}))],
    publications:[{draftId:'upload-only',phase:'draft_uploaded'}, ...active.map(([phase]) => ({draftId:phase,phase}))],
    handoffWaits:[{reportId:'report-fixture',ticketKey:'PRE-00123',projectId:'wechat',reason:'editorial_project_unavailable',retryAt:10000}],
    contentReviews:[{draftId:'owner-only',state:'passed'}],
    confirmedPublications:[
      {draftId:'owner-only',title:'老板已确认的稿件',confirmedAt:1000,articleId:null},
      {draftId:'owner-linked',title:'已经关联的稿件',confirmedAt:2000,articleId:'linked-id',accountId:'account'},
      {draftId:'verified-only',title:'仅凭据已发表',confirmedAt:null,publishedAt:3000,articleId:'verified-id',accountId:'account'},
    ],
  }}));
  await page.route('**/v1/topic-rounds', route => route.fulfill({json:{rounds:[{
    reportId:'chosen',chosenOptionId:'article',projectId:'wechat',factKey:'wechat-topics-2026-12-09',
    state:'answered',evidenceRefs:[],decision:{options:[{id:'article',label:'演示选题'}]},
  }]}}));
  await page.route('**/v1/operations/drafts/owner-only/lifecycle',route=>route.fulfill({json:{
    draft:{directiveId:'owner-only',detail:'老板已确认的稿件',state:'written',status:'done',publicationConfirmedAt:1000,canConfirmPublication:false},
    job:null,review:null,publication:{phase:'public_published',publicArticle:null},
  }}));
  let measured=false;
  await page.route(/\/v1\/wechat\/reach(?:\?|$)/,route=>route.fulfill({json:{reports:measured?[{
    projectId:'wechat',accountId:'account',articleId:'linked-id',publishedOn:'2026-12-09',
    report:{target:{title:'已经关联的稿件',readUsers:7},windowDays:1,medianReadUsers:5,differenceReadUsers:2,gaps:[]},
  }]:[]}}));
  const open=async()=>{
    await page.goto('http://127.0.0.1:'+server.address().port+'/');
    await page.locator('#token').fill(token);
    await page.getByRole('button',{name:'连接',exact:true}).click();
    await page.locator('a[href="#/ops"]').first().click();
  };
  await open();
  const waiting=page.locator('#ops-work');
  await waiting.getByText('目标运营项目不可用',{exact:true}).waitFor();
  assert.match(await waiting.innerText(),/下次核对/);
  assert.equal(await waiting.getByRole('link',{name:'PRE-00123'}).getAttribute('href'),'#/tickets/PRE-00123');
  const list=page.locator('#published');
  const tiles=page.locator('#ops-drafts');
  assert.match(await tiles.locator('a[href="#/article/upload-only"]').innerText(),/在草稿箱，等你群发/);
  for (const [phase,label] of active) {
    const tile=tiles.locator('a[href="#/article/'+phase+'"]');
    assert.ok((await tile.innerText()).includes(label),phase+' should not imply a public post');
  }
  await list.getByRole('link',{name:'老板已确认的稿件'}).waitFor();
  assert.equal(await list.getByRole('link',{name:'老板已确认的稿件'}).getAttribute('href'),'#/article/owner-only');
  assert.match(await list.innerText(),/待关联文章 ID/);
  assert.match(await list.innerText(),/暂无阅读数据/);
  assert.equal(await list.getByRole('link',{name:'仅凭据已发表'}).count(),1);
  assert.match(await list.innerText(),/已关联发表凭据/);
  assert.equal(await list.getByText('仅上传草稿箱',{exact:true}).count(),0);
  await list.getByRole('link',{name:'老板已确认的稿件'}).click();
  await page.locator('#article-title').getByText('老板已确认的稿件',{exact:true}).waitFor();
  await page.locator('#article-pipeline li.done').last().waitFor();
  assert.equal(await page.locator('#article-pipeline li.current').count(),0,'an older confirmed article never looks active');
  assert.deepEqual(await page.locator('#article-pipeline li.done span').allTextContents(),
    ['选题','写稿','审稿（可选）','你确认','草稿箱','发表'],'all named stages are complete');
  assert.equal(await page.locator('#article-chips button').count(),0,'history cannot offer upload again');
  await page.locator('#article-back').click();
  await page.evaluate(() => { location.hash='#/topics/chosen'; });
  const selected = page.locator('.topic-draft').filter({hasText:'仅上传草稿箱'});
  await selected.waitFor();
  assert.equal(await page.locator('#topic-days .topic-day small').first().textContent(),'在草稿箱，等你群发');
  assert.match(await selected.innerText(),/在草稿箱，等你群发/);
  await page.locator('a[href="#/ops"]').first().click();
  await page.locator('a[href="#/ops/bilibili"]').click();
  await list.getByText('暂无已发布内容的数据。',{exact:true}).waitFor();
  assert.equal(await list.getByRole('link',{name:'老板已确认的稿件'}).count(),0);
  measured=true;
  await open();
  await list.getByText(/你已确认发表.*已有复盘/).waitFor();
  await list.getByRole('button',{name:'已经关联的稿件 · 1 天'}).click();
  await page.locator('#reach').getByText(/阅读人数 7/).waitFor();
  assert.equal(await list.getByRole('link',{name:'已经关联的稿件'}).count(),1);
});

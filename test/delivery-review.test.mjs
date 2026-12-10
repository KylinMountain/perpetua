import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from '../dist/core/storage.js';
import { Governance } from '../dist/core/governance.js';
import { EngineeringDelivery } from '../dist/business/engineering/engineering-delivery.js';
import { Operations } from '../dist/business/editorial/operations.js';
import { freezeContent, parseSavedContentReview } from '../dist/business/editorial/content-review.js';
import { IdeaExploration, PrototypeNotStarted } from '../dist/business/lab/idea-exploration.js';

const report = frozen => '## 审稿报告\n\n核对了来源 ' + frozen.sources[0].id + ' 与冻结稿件 ' + frozen.packageDigest.slice(0,12) + '。'
  + '\n\n- 工程复盘的结论与交付记录一致，测试与评审过程交代清楚，可以给 Owner 决定。';

async function fixture(t,options={}) {
  const root = await mkdtemp(join(tmpdir(),'perpetua-named-review-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const repo=join(root,'repo'), articles=join(root,'articles');
  await mkdir(repo); await mkdir(articles);
  execFileSync('git',['-C',repo,'init','-q']);
  await writeFile(join(repo,'value.mjs'),'export default 0;');
  execFileSync('git',['-C',repo,'add','.']);
  execFileSync('git',['-C',repo,'-c','user.name=test','-c','user.email=test@example.invalid','commit','-qm','base']);
  const storage=await Storage.open(join(root,'state.sqlite')); t.after(()=>storage.close());
  const governance=new Governance(storage,options.now && {now:options.now});
  for (const [projectId,workspace] of [['eng',repo],['ops',articles]]) assert.equal(governance.command('owner',{
    version:1,commandId:'create-'+projectId,type:'CreateProject',projectId,payload:{title:projectId,workspace}}).verdict,'allow');
  storage.db.exec("UPDATE projects SET state='active'; INSERT INTO project_department(owner_id,project_id,department) VALUES ('owner','ops','operations')");
  const calls={engineer:0,reviews:[],writes:[]};
  const delivery=new EngineeringDelivery(storage.db,governance,'owner',()=>({kind:'codex',bin:'fixture'}),undefined,
    async (_agent,workspace,_prompt,_signal,_record,turn)=>{ calls.engineer++; turn.started(); await writeFile(join(workspace,'value.mjs'),'export default 1;'); return '已修复'; },
    options.now,{discover:options.discover});
  const config={writer:{kind:'codex',bin:'fixture'},reviewer:{kind:'codex',bin:'fixture'},
    now:options.now, checkQuota:options.checkQuota,
    runWriter:async (_agent,directory,prompt,signal)=>{calls.writes.push({directory,prompt,signal});
      if(options.writeBarrier) await options.writeBarrier(signal);
      await writeFile(join(directory,'final.md'),'# 复盘\n\n研发已做完');
      if(options.extraSources) { await mkdir(join(directory,'sources'),{recursive:true});
        for (const [name,text] of Object.entries(options.extraSources)) await writeFile(join(directory,'sources',name),text); }
      return '{"title":"工程复盘"}';},
    runReviewer:async (_agent,prompt)=>{calls.reviews.push(prompt);const frozen=JSON.parse(prompt.split('\n冻结材料：\n').at(-1).split('\n\n材料到此为止')[0]);
      if(options.duringReview) await options.duringReview(frozen,calls.writes.at(-1).directory);
      return JSON.stringify({version:1,reviewId:frozen.reviewId,packageDigest:frozen.packageDigest,status:'completed',report:report(frozen)});}};
  const operations=new Operations(storage.db,governance,'owner',config);
  const input={projectId:'eng',goal:'修复value',session:{mode:'new',tool:'codex'},workspace:'main',
    editorial:{projectId:'ops'},operationId:'owner-request-1',correlationId:'commission-1'};
  const jobs=()=>delivery.overview('eng');
  const drafts=()=>operations.overview().jobs;
  return {root,repo,storage,governance,delivery,operations,input,calls,jobs,drafts,config};
}

async function prototypeFixture(t,options={}) {
  const context=await fixture(t,options);
  const {storage,governance,delivery,input,root}=context;
  const command=(projectId,type,payload)=>{
    const version=governance.status('owner').find(project=>project.id===projectId)?.version;
    const result=governance.command('owner',{version:1,commandId:type+'-'+projectId,projectId,type,payload,
      ...(version ? {expectedVersion:version} : {})});
    assert.equal(result.verdict,'allow',result.reason);
  };
  command('lab','CreateProject',{title:'实验室',workspace:root});
  for(const [projectId,department] of [['lab','lab'],['eng','engineering']]) {
    command(projectId,'ActivateCharter',{purpose:'完成有界原型探索',reportIntervalMs:60_000});
    command(projectId,'SetBudget',{units:10});
    command(projectId,'RecordProjectDirective',{kind:'handover',payload:{department}});
  }
  let submitted;
  const lab=new IdeaExploration(storage.db,governance,{prototype:{
    submit:async request=>{
      const placement=options.discover
        ? {workspace:'auto',session:{mode:'resume',tool:'codex',sessionId:'prior-prototype'}}
        : {workspace:'main'};
      submitted={...input,editorial:undefined,...placement,operationId:request.operationId,
        correlationId:request.explorationId,parentExplorationId:request.explorationId};
      const reply=await delivery.dispatch(submitted);
      if(reply.status==='denied') throw new PrototypeNotStarted(reply.reason);
      return {reportId:reply.reportId};
    },
    inspect:()=>({state:'running'}),stop:()=>{},
  }});
  assert.equal(lab.configure('owner',{projectId:'lab',weeklyUnits:10,maxConcurrent:2}).status,'configured');
  assert.equal(lab.capture('owner',{ideaId:'prototype',text:'尝试最小原型',messageId:'prototype-message'}).status,'captured');
  assert.equal(lab.start('owner',{ideaId:'prototype',requestId:'prototype-start',expectedVersion:lab.detail('owner','prototype').version,
    projectId:'lab',mode:'prototype',question:'最小原型能否跑起来？',criteria:'只完成给定目标并保留 agent 的说明',
    maxUnits:3,maxAttempts:3,deadline:Date.now()+60_000,reviewAt:Date.now()+30_000,
    prototype:{projectId:'eng',goal:input.goal,maxUnits:1}}).status,'accepted');
  const park=()=>{
    const idea=lab.detail('owner','prototype');
    assert.equal(lab.decide('owner',{ideaId:idea.id,decisionId:'park-prototype',expectedVersion:idea.version,
      action:'park',reason:'暂停原型，保留已产生的材料'}).state,'parked');
  };
  return {...context,lab,park,submitted:()=>submitted};
}

async function explicitlyReviewFirstDraft(operations, drafts) {
  const draft = drafts()[0];
  assert.equal(operations.draftLifecycle(draft.draftId).review,null,'the draft is first delivered to the Owner');
  assert.equal((await operations.requestReview({draftId:draft.draftId})).status,'queued');
  assert.equal(await operations.writeChosenDrafts(),true);
}

test('finished work hands off to one named article right away; retries create no second article',async t=>{
  const {delivery,operations,input,calls,jobs,drafts,storage}=await fixture(t);
  const assigned=await delivery.dispatch(input);
  assert.equal(assigned.status,'queued'); assert.ok(assigned.leadEmployeeId); assert.equal(assigned.qaEmployeeId,undefined);
  assert.equal((await delivery.dispatch(input)).reportId,assigned.reportId);
  await delivery.next();
  assert.equal(jobs()[0].state,'in_review');
  assert.equal(await operations.writeChosenDrafts(),false,'work waiting for the 老板 to look is not handed over');
  assert.ok(delivery.close({reportId:assigned.reportId}));
  assert.equal(jobs()[0].state,'done');
  assert.equal(calls.engineer,1);
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM engineering_qa_requests').get().n,0);
  assert.equal((await delivery.dispatch(input)).reportId,assigned.reportId,'completed message replay does not redispatch');
  assert.equal((await delivery.dispatch({...input,goal:'another goal'})).reason,'operation_payload_conflict');
  assert.ok(await operations.writeChosenDrafts());
  await explicitlyReviewFirstDraft(operations,drafts);
  assert.equal(calls.writes.length,1); assert.equal(calls.reviews.length,1);
  const draft=drafts()[0];
  assert.equal(draft.state,'complete'); assert.notEqual(draft.leadEmployeeId,draft.reviewerEmployeeId);
  const review=operations.overview().contentReviews[0];
  assert.equal(review.authorEmployeeId,draft.leadEmployeeId); assert.equal(review.reviewerEmployeeId,draft.reviewerEmployeeId);
  assert.equal(JSON.parse(review.executionContext).sessionId,null);
  assert.equal(operations.handoff({reportId:assigned.reportId,projectId:'ops'}),true);
  assert.equal(await operations.writeChosenDrafts(),false);
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM engineering_editorial_handoffs').get().n,1);
  const material=JSON.parse(storage.db.prepare('SELECT material FROM engineering_editorial_handoffs').get().material);
  assert.match(material.report,/已修复/); assert.equal(material.check,undefined);
  assert.equal(jobs()[0].overallState,'done'); assert.equal(jobs()[0].dependencies[0].draftId,draft.draftId);
});

test('article cancellation drains its active writer and fences late success without cancelling engineering',async t=>{
  let started,release;
  const entered=new Promise(resolve=>{started=resolve;});
  const barrier=new Promise(resolve=>{release=resolve;});
  const {delivery,operations,input,jobs,drafts,calls,storage}=await fixture(t,{writeBarrier:async()=>{started();await barrier;}});
  const assigned=await delivery.dispatch(input); await delivery.next(); assert.ok(delivery.close({reportId:assigned.reportId}));
  const writing=operations.writeChosenDrafts(); await entered;
  const draftId=drafts()[0].draftId;
  assert.ok(operations.cancelDraft({draftId,note:'仅取消文章'}));
  assert.equal(drafts()[0].cancellationState,'draining'); assert.equal(calls.writes[0].signal.aborted,true);
  release(); await writing;
  assert.equal(drafts()[0].cancellationState,'cancelled'); assert.equal(drafts()[0].exitConfirmed,1);
  assert.equal(calls.reviews.length,0); assert.equal(jobs()[0].state,'done');
  assert.equal(operations.retryDraft(draftId),false); assert.equal(await operations.writeChosenDrafts(),false);
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM engineering_editorial_handoffs').get().n,1);
});

test('direct content review keeps original editor and binds the requested version',async t=>{
  const {delivery,operations,input,drafts,calls,storage}=await fixture(t);
  const assigned=await delivery.dispatch(input); await delivery.next(); assert.ok(delivery.close({reportId:assigned.reportId}));
  await operations.writeChosenDrafts();
  await explicitlyReviewFirstDraft(operations,drafts);
  const draft=drafts()[0];
  assert.equal((await operations.requestReview({draftId:draft.draftId,employeeId:draft.leadEmployeeId})).status,'denied');
  const fresh=operations.team.save({name:'第二审稿人',department:'operations',role:'reviewer',instructions:'核对引用',runtime:'codex'});
  const row=storage.db.prepare('SELECT * FROM operations_drafts WHERE directive_id=?').get(draft.draftId);
  const snapshot=JSON.parse(storage.db.prepare('SELECT snapshot_json FROM content_reviews WHERE draft_id=? ORDER BY rowid DESC').get(draft.draftId).snapshot_json);
  const frozen=await freezeContent(row.directory,snapshot.title,snapshot.topic);
  const request={draftId:draft.draftId,employeeId:fresh,expectedPackageDigest:frozen.packageDigest,operationId:'review-direct'};
  const [queued,again]=await Promise.all([operations.requestReview(request),operations.requestReview(request)]); assert.equal(queued.status,'queued'); assert.equal(again.reviewId,queued.reviewId);
  assert.equal((await operations.requestReview(request)).reviewId,queued.reviewId);
  assert.ok(await operations.writeChosenDrafts());
  assert.equal(calls.writes.length,1); assert.equal(calls.reviews.length,2);
  assert.equal(drafts()[0].leadEmployeeId,draft.leadEmployeeId); assert.equal(drafts()[0].reviewerEmployeeId,fresh);
  assert.match(calls.reviews.at(-1),/第二审稿人/);
});

test('over 1MB of visible evidence stays in the frozen manifest; whole sources that fit are sent and the rest are named',async t=>{
  const page='<p>这是用于核对边界的真实文本，不是图片、脚本或编码。</p>'.repeat(4_000);
  const {delivery,operations,input,calls,drafts,storage}=await fixture(t,{extraSources:{
    'page-1.html':page,'page-2.html':page,'page-3.html':page,'page-4.html':page}});
  const assigned=await delivery.dispatch(input); await delivery.next(); assert.ok(delivery.close({reportId:assigned.reportId}));
  assert.equal(await operations.writeChosenDrafts(),true);
  await explicitlyReviewFirstDraft(operations,drafts);
  assert.equal(calls.writes.length,1);
  assert.equal(calls.reviews.length,1,'the review runs instead of stalling on oversized evidence');
  const sent=JSON.parse(calls.reviews[0].split('\n冻结材料：\n').at(-1).split('\n\n材料到此为止')[0]);
  assert.ok(Buffer.byteLength(JSON.stringify(sent.sources))<=512*1024+8_192);
  assert.ok(sent.sources.every(source=>!source.text.endsWith('…')),'no source is truncated');
  assert.ok(sent.omittedSources.length>=1,'what did not fit whole is named for the reviewer');
  const review=operations.overview().contentReviews[0];
  const frozen=JSON.parse(storage.db.prepare('SELECT snapshot_json FROM content_reviews WHERE review_id=?').get(review.reviewId).snapshot_json);
  assert.ok(frozen.sources.reduce((sum,source)=>sum+source.size,0)>1_200_000,'the referenced sources alone are over 1MB');
  assert.ok(frozen.sources.every(source=>source.text===undefined),'source bodies stay on disk');
});

test('a referenced source changed during review invalidates the review and says which file changed',async t=>{
  const {delivery,operations,input,drafts,calls,storage}=await fixture(t,{extraSources:{'page.html':'原始来源'},
    duringReview:async (frozen,writerDirectory)=>{
      const scope=frozen.sources.find(source=>source.path==='sources/page.html');
      assert.equal(scope.absolutePath,undefined,'the review process gets the text, not the writer-owned path');
      assert.equal(scope.text,'原始来源');
      // Mutate outside the reviewer through the writer-side fixture, after projection.
      await writeFile(join(writerDirectory,'sources','page.html'),'审稿期间被替换的来源');
    }});
  const assigned=await delivery.dispatch(input); await delivery.next(); assert.ok(delivery.close({reportId:assigned.reportId}));
  await operations.writeChosenDrafts();
  await explicitlyReviewFirstDraft(operations,drafts);
  const review=operations.overview().contentReviews[0];
  assert.equal(review.state,'unknown');
  assert.equal(review.result.reason,'draft_changed_during_review');
  assert.equal(review.result.problems[0].path,'sources/page.html');
  assert.match(review.result.problems[0].detail,/内容已变化/);
  assert.equal(drafts()[0].state,'blocked');
  assert.equal(storage.db.prepare("SELECT count(*) AS n FROM content_reviews WHERE state='passed'").get().n,0);
  assert.equal(calls.reviews.length,1);
});

test('a legacy inline review record stays readable and re-reviewing the draft freezes a new reference version',async t=>{
  const {delivery,operations,input,drafts,calls,storage}=await fixture(t);
  const assigned=await delivery.dispatch(input); await delivery.next(); assert.ok(delivery.close({reportId:assigned.reportId}));
  await operations.writeChosenDrafts();
  await explicitlyReviewFirstDraft(operations,drafts);
  const draft=drafts()[0];
  const current=JSON.parse(storage.db.prepare('SELECT snapshot_json FROM content_reviews WHERE draft_id=? ORDER BY rowid DESC LIMIT 1').get(draft.draftId).snapshot_json);
  const legacyDigest='a'.repeat(64);
  const legacy={version:1,title:'旧稿',topic:current.topic,standards:current.standards,standardsDigest:current.standardsDigest,
    markdown:{digest:current.markdown.digest,text:'旧正文'},html:null,
    sources:[{id:'source-1',path:'sources/engineering.json',digest:current.sources[0].digest,text:'旧来源'}],uploadDigest:null,packageDigest:legacyDigest};
  const legacyReport={version:2,packageDigest:legacyDigest,report:'## 旧审稿报告\n\n这是历史版本的审稿报告，逐条核对了当时的来源与正文，结论仍可回看。'};
  storage.db.prepare(`INSERT INTO content_reviews(owner_id,draft_id,review_id,state,agent,package_digest,upload_digest,snapshot_json,result_json,created_at,finished_at)
    VALUES ('owner',?,'review-legacy','passed','codex',?,NULL,?,?,0,0)`).run(draft.draftId,legacyDigest,JSON.stringify(legacy),JSON.stringify(legacyReport));
  const saved=operations.overview().contentReviews.find(review=>review.reviewId==='review-legacy');
  assert.equal(saved.state,'passed'); assert.match(saved.result.report,/历史版本/);
  assert.equal(parseSavedContentReview(JSON.stringify(legacyReport),legacy,'review-legacy')?.packageDigest,legacyDigest,
    'a report saved against the legacy inline package still parses');
  const requested=await operations.requestReview({draftId:draft.draftId});
  assert.equal(requested.status,'queued'); assert.notEqual(requested.packageDigest,legacyDigest);
  assert.equal(await operations.writeChosenDrafts(),true);
  assert.ok(operations.overview().contentReviews.some(review=>review.reviewId==='review-legacy'),'the old record is still readable');
  assert.equal(operations.overview().contentReviews.find(review=>review.reviewId===requested.reviewId).state,'passed');
  assert.equal(calls.reviews.length,2);
  assert.equal(JSON.parse(storage.db.prepare('SELECT snapshot_json FROM content_reviews WHERE review_id=?').get(requested.reviewId).snapshot_json).version,2);
});

test('source edits after the work is done cannot enter a new handoff or pass another article review',async t=>{
  let now=Date.now();
  const {delivery,operations,input,jobs,repo,drafts}=await fixture(t,{now:()=>now});
  const assigned=await delivery.dispatch(input); await delivery.next(); assert.ok(delivery.close({reportId:assigned.reportId}));
  const original=jobs()[0].artifactDigest;
  await writeFile(join(repo,'value.mjs'),'export default 2;');
  assert.equal(operations.handoff({reportId:assigned.reportId,projectId:'ops',expectedArtifactDigest:original}),false);
  assert.equal(await operations.writeChosenDrafts(),false);
  const [wait] = operations.overview().handoffWaits;
  assert.equal(wait.reason,'engineering_artifact_changed');
  await writeFile(join(repo,'value.mjs'),'export default 1;');
  assert.equal(await operations.writeChosenDrafts(),false,'restoring the source does not erase the scheduled retry');
  now=wait.retryAt;
  assert.ok(await operations.writeChosenDrafts());
  const draft=drafts()[0];
  await writeFile(join(repo,'value.mjs'),'export default 3;');
  assert.equal((await operations.requestReview({draftId:draft.draftId})).status,'denied');
  assert.equal(drafts()[0].materialState,'stale');
});

test('prototype dispatch rechecks the parent after asynchronous placement and cannot enqueue after park',async t=>{
  let entered,release;
  const discovering=new Promise(resolve=>{entered=resolve;});
  const barrier=new Promise(resolve=>{release=resolve;});
  const {lab,park,delivery,calls,jobs}=await prototypeFixture(t,{discover:async()=>{entered();await barrier;return [];}});
  const launch=lab.tick();
  try {
    await Promise.race([discovering,launch.then(()=>{throw new Error('prototype should be awaiting placement');})]);
    park();
  } finally { release(); }
  await launch;
  assert.equal(jobs().length,0,'a late submit cannot create a child outside its parent authorization');
  assert.equal(await delivery.next(),false); assert.equal(calls.engineer,0);
});

test('prototype workers enforce the reserved parent scope before starting a queued child',async t=>{
  await t.test('active parent executes its bounded child and a different operation cannot borrow its reservation',async t=>{
    const {lab,delivery,calls,jobs,submitted}=await prototypeFixture(t);
    await lab.tick(); assert.equal(jobs()[0].state,'queued');
    assert.equal((await delivery.dispatch({...submitted(),operationId:'unrelated-prototype-operation'})).reason,'parent_exploration_not_current');
    await delivery.next();
    assert.equal(calls.engineer,1); assert.equal(jobs()[0].state,'done');
  });
  await t.test('park after enqueue prevents the worker from invoking the engineer even before the bridge polls stop',async t=>{
    const {lab,park,delivery,calls,jobs,storage}=await prototypeFixture(t);
    await lab.tick(); assert.equal(jobs()[0].state,'queued');
    park(); await delivery.next();
    assert.equal(calls.engineer,0); assert.equal(jobs()[0].state,'blocked');
    assert.match(storage.db.prepare('SELECT detail FROM engineering_delivery WHERE report_id=?').get(jobs()[0].reportId).detail,/父探索/);
  });
});

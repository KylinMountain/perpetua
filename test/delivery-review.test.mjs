import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from '../dist/core/storage.js';
import { Governance } from '../dist/core/governance.js';
import { EngineeringDelivery, runCheck } from '../dist/core/engineering-delivery.js';
import { Operations } from '../dist/core/operations.js';
import { freezeContent } from '../dist/core/content-review.js';
import { IdeaExploration, PrototypeNotStarted } from '../dist/core/idea-exploration.js';

const result = frozen => JSON.stringify({ version:1,packageDigest:frozen.packageDigest,standardsDigest:frozen.standardsDigest,
  verdict:'pass',summary:'核对来源与冻结稿件',checks:Object.keys(frozen.standards.criteria).map(criterion => ({criterion,status:'pass',detail:'已核对'})),
  claims:[{claim:'已完成研发验收',sourceId:frozen.sources[0].id,quote:frozen.sources[0].text.slice(0,40)}],issues:[] });

async function fixture(t,options={}) {
  const root = await mkdtemp(join(tmpdir(),'perpetua-named-review-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const repo=join(root,'repo'), articles=join(root,'articles');
  await mkdir(repo); await mkdir(articles);
  execFileSync('git',['-C',repo,'init','-q']);
  await writeFile(join(repo,'value.mjs'),'export default 0;');
  await writeFile(join(repo,'value.test.mjs'),"import test from 'node:test'; import assert from 'node:assert/strict'; import value from './value.mjs'; test('goal',()=>assert.equal(value,1));");
  execFileSync('git',['-C',repo,'add','.']);
  execFileSync('git',['-C',repo,'-c','user.name=test','-c','user.email=test@example.invalid','commit','-qm','base']);
  const storage=await Storage.open(join(root,'state.sqlite')); t.after(()=>storage.close());
  const governance=new Governance(storage);
  for (const [projectId,workspace] of [['eng',repo],['ops',articles]]) assert.equal(governance.command('owner',{
    version:1,commandId:'create-'+projectId,type:'CreateProject',projectId,payload:{title:projectId,workspace}}).verdict,'allow');
  storage.db.exec("UPDATE projects SET state='active'; INSERT INTO project_department(owner_id,project_id,department) VALUES ('owner','ops','operations')");
  const calls={engineer:0,checks:[],reviews:[],writes:[]};
  const delivery=new EngineeringDelivery(storage.db,governance,'owner',()=>({kind:'codex',bin:'fixture'}),undefined,
    async (_agent,workspace,_prompt,_signal,_record,turn)=>{ calls.engineer++; turn.started(); await writeFile(join(workspace,'value.mjs'),'export default 1;'); return '已修复'; },
    async (...args)=>{calls.checks.push(args[3]); return runCheck(...args);},undefined,{discover:options.discover});
  const config={writer:{kind:'codex',bin:'fixture'},reviewer:{kind:'codex',bin:'fixture'},
    runWriter:async (_agent,directory,prompt,signal)=>{calls.writes.push({directory,prompt,signal});
      if(options.writeBarrier) await options.writeBarrier(signal);
      await writeFile(join(directory,'final.md'),'# 复盘\n\n已完成研发验收'); return '{"title":"工程复盘"}';},
    runReviewer:async (_agent,prompt)=>{calls.reviews.push(prompt);return result(JSON.parse(prompt.split('\n冻结材料：\n').at(-1)));}};
  const operations=new Operations(storage.db,governance,'owner',config);
  const input={projectId:'eng',goal:'修复value',session:{mode:'new',tool:'codex'},workspace:'main',check:'value.test.mjs',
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
      submitted={...input,editorial:undefined,workspace:options.discover ? 'auto' : 'main',operationId:request.operationId,
        correlationId:request.explorationId,parentExplorationId:request.explorationId,requireOwnerReview:false};
      const reply=await delivery.dispatch(submitted);
      if(reply.status==='denied') throw new PrototypeNotStarted(reply.reason);
      return {reportId:reply.reportId};
    },
    inspect:()=>({state:'running'}),stop:()=>{},
  }});
  assert.equal(lab.configure('owner',{projectId:'lab',weeklyUnits:10,maxConcurrent:2}).status,'configured');
  assert.equal(lab.capture('owner',{ideaId:'prototype',text:'尝试最小原型',messageId:'prototype-message'}).status,'captured');
  assert.equal(lab.start('owner',{ideaId:'prototype',requestId:'prototype-start',expectedVersion:lab.detail('owner','prototype').version,
    projectId:'lab',mode:'prototype',question:'最小原型能否通过独立测试？',criteria:'只完成给定目标并保留测试证据',
    maxUnits:3,maxAttempts:3,deadline:Date.now()+60_000,reviewAt:Date.now()+30_000,
    prototype:{projectId:'eng',goal:input.goal,check:input.check,maxUnits:1}}).status,'accepted');
  const park=()=>{
    const idea=lab.detail('owner','prototype');
    assert.equal(lab.decide('owner',{ideaId:idea.id,decisionId:'park-prototype',expectedVersion:idea.version,
      action:'park',reason:'暂停原型，保留已产生的材料'}).state,'parked');
  };
  return {...context,lab,park,submitted:()=>submitted};
}

test('named QA binds exact artifact and author; authorized handoff and retries create one article',async t=>{
  const {delivery,operations,input,calls,jobs,drafts,storage}=await fixture(t);
  const assigned=await delivery.dispatch(input);
  assert.equal(assigned.status,'queued'); assert.ok(assigned.leadEmployeeId); assert.notEqual(assigned.leadEmployeeId,assigned.qaEmployeeId);
  assert.equal((await delivery.dispatch(input)).reportId,assigned.reportId);
  await delivery.next();
  assert.equal(jobs()[0].state,'done');
  assert.equal(calls.engineer,1); assert.equal(calls.checks.length,2);
  for(const context of calls.checks){assert.equal(context.employeeId,assigned.qaEmployeeId);assert.equal(context.authorEmployeeId,assigned.leadEmployeeId);assert.equal(context.sessionId,null);assert.equal(context.permissions,'verify_only');}
  assert.equal(jobs()[0].evidence.artifactDigest,jobs()[0].artifactDigest);
  assert.equal(jobs()[0].evidence.qaEmployeeId,assigned.qaEmployeeId);
  assert.equal(jobs()[0].evidence.context,undefined,'the QA profile and memories stay out of shared delivery evidence');
  const privateQA=storage.db.prepare("SELECT evidence FROM engineering_qa_requests WHERE state='passed' LIMIT 1").get();
  assert.ok(JSON.parse(privateQA.evidence).context,'the QA request keeps its own context');
  assert.equal((await delivery.dispatch(input)).reportId,assigned.reportId,'completed message replay does not redispatch');
  assert.equal((await delivery.dispatch({...input,goal:'another goal'})).reason,'operation_payload_conflict');
  assert.ok(await operations.writeChosenDrafts());
  assert.equal(calls.writes.length,1); assert.equal(calls.reviews.length,1);
  const draft=drafts()[0];
  assert.equal(draft.state,'complete'); assert.notEqual(draft.leadEmployeeId,draft.reviewerEmployeeId);
  const review=operations.overview().contentReviews[0];
  assert.equal(review.authorEmployeeId,draft.leadEmployeeId); assert.equal(review.reviewerEmployeeId,draft.reviewerEmployeeId);
  assert.equal(JSON.parse(review.executionContext).sessionId,null);
  assert.equal(operations.handoff({reportId:assigned.reportId,projectId:'ops'}),true);
  assert.equal(await operations.writeChosenDrafts(),false);
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM engineering_editorial_handoffs').get().n,1);
  assert.equal(JSON.parse(storage.db.prepare('SELECT material FROM engineering_editorial_handoffs').get().material).check.context,undefined,
    'editorial source material never carries the QA reviewer profile');
  assert.equal(jobs()[0].overallState,'done'); assert.equal(jobs()[0].dependencies[0].draftId,draft.draftId);
});

test('required Owner review blocks handoff and old shown artifact cannot approve it',async t=>{
  const {delivery,operations,input,jobs}=await fixture(t);
  const assigned=await delivery.dispatch({...input,requireOwnerReview:true}); await delivery.next();
  assert.equal(jobs()[0].state,'review'); assert.equal(await operations.writeChosenDrafts(),false);
  assert.equal(delivery.review({reportId:assigned.reportId,attempt:1,accepted:true,note:'',expectedArtifactDigest:'0'.repeat(64)}),false);
  assert.ok(delivery.review({reportId:assigned.reportId,attempt:1,accepted:true,note:'已核对',expectedArtifactDigest:jobs()[0].artifactDigest}));
  assert.ok(await operations.writeChosenDrafts());
});

test('standalone QA preserves author, denies self-review, and rejects a changed queued version',async t=>{
  const {delivery,input,jobs,repo,calls,storage}=await fixture(t);
  const assigned=await delivery.dispatch(input); await delivery.next();
  assert.equal((await delivery.requestQA({reportId:assigned.reportId,attempt:1,employeeId:assigned.leadEmployeeId})).status,'denied');
  const request={reportId:assigned.reportId,attempt:1,expectedArtifactDigest:jobs()[0].artifactDigest,operationId:'qa-direct'};
  const [qa,again]=await Promise.all([delivery.requestQA(request),delivery.requestQA(request)]); assert.equal(qa.status,'queued'); assert.equal(again.requestId,qa.requestId);
  assert.equal((await delivery.requestQA(request)).requestId,qa.requestId);
  const count=calls.checks.length;
  await writeFile(join(repo,'value.mjs'),'export default 2;');
  assert.ok(await delivery.next());
  assert.equal(calls.checks.length,count,'stale request never executes its test against an unseen version');
  assert.equal(storage.db.prepare('SELECT state FROM engineering_qa_requests WHERE request_id=?').get(qa.requestId).state,'stale');
  assert.equal(jobs()[0].leadEmployeeId,assigned.leadEmployeeId); assert.equal(calls.engineer,1);
});

test('article cancellation drains its active writer and fences late success without cancelling engineering',async t=>{
  let started,release;
  const entered=new Promise(resolve=>{started=resolve;});
  const barrier=new Promise(resolve=>{release=resolve;});
  const {delivery,operations,input,jobs,drafts,calls,storage}=await fixture(t,{writeBarrier:async()=>{started();await barrier;}});
  await delivery.dispatch(input); await delivery.next();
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
  await delivery.dispatch(input); await delivery.next(); await operations.writeChosenDrafts();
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

test('new engineering evidence invalidates dependent material and never silently creates another article',async t=>{
  const {delivery,operations,input,jobs,drafts,repo,storage,calls}=await fixture(t);
  const assigned=await delivery.dispatch(input); await delivery.next(); await operations.writeChosenDrafts();
  const original=drafts()[0].draftId;
  await writeFile(join(repo,'value.mjs'),'export default 0;');
  const qa=await delivery.requestQA({reportId:assigned.reportId,attempt:1,operationId:'verify-new-source'});
  assert.equal(qa.status,'queued'); await delivery.next();
  assert.equal(jobs()[0].state,'returned');
  assert.ok(delivery.resume({reportId:assigned.reportId,attempt:1,runtime:'codex'}));
  await delivery.next();
  assert.equal(jobs()[0].attempt,2); assert.equal(jobs()[0].leadEmployeeId,assigned.leadEmployeeId);
  await operations.writeChosenDrafts();
  assert.equal(drafts()[0].draftId,original); assert.equal(drafts()[0].materialState,'stale'); assert.equal(drafts()[0].state,'blocked');
  assert.equal(calls.writes.length,1); assert.equal(storage.db.prepare('SELECT count(*) AS n FROM engineering_editorial_handoffs').get().n,1);
});

test('same review round cannot approve changed working files through async or legacy entrypoints',async t=>{
  const {delivery,operations,input,jobs,repo,calls}=await fixture(t);
  for (const mode of ['async','sync']) {
    const assigned=await delivery.dispatch({...input,requireOwnerReview:true,operationId:'approval-'+mode});
    await delivery.next();
    const shown=jobs().find(job=>job.reportId===assigned.reportId);
    assert.equal(shown.state,'review');
    await writeFile(join(repo,'value.mjs'),'export default 2;');
    const approval={reportId:assigned.reportId,attempt:1,accepted:true,note:'',expectedArtifactDigest:shown.artifactDigest};
    assert.equal(mode==='async' ? await delivery.reviewVerified(approval) : delivery.review(approval),false);
    assert.equal(operations.handoff({reportId:assigned.reportId,projectId:'ops'}),false);
    assert.equal(jobs().find(job=>job.reportId===assigned.reportId).state,'returned');
  }
  assert.equal(calls.writes.length,0);
});

test('source edits after acceptance cannot enter a new handoff or pass another article review',async t=>{
  const {delivery,operations,input,jobs,repo,drafts}=await fixture(t);
  const assigned=await delivery.dispatch(input); await delivery.next();
  const original=jobs()[0].artifactDigest;
  await writeFile(join(repo,'value.mjs'),'export default 2;');
  assert.equal(operations.handoff({reportId:assigned.reportId,projectId:'ops',expectedArtifactDigest:original}),false);
  assert.equal(await operations.writeChosenDrafts(),false);
  await writeFile(join(repo,'value.mjs'),'export default 1;');
  assert.ok(await operations.writeChosenDrafts());
  const draft=drafts()[0];
  await writeFile(join(repo,'value.mjs'),'export default 3;');
  assert.equal((await operations.requestReview({draftId:draft.draftId,expectedPackageDigest:draft.packageDigest})).status,'denied');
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

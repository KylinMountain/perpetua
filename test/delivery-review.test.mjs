import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from '../dist/core/storage.js';
import { Governance } from '../dist/core/governance.js';
import { EngineeringDelivery } from '../dist/core/engineering-delivery.js';
import { Operations } from '../dist/core/operations.js';
import { freezeContent } from '../dist/core/content-review.js';
import { IdeaExploration, PrototypeNotStarted } from '../dist/core/idea-exploration.js';

const result = frozen => '## 审稿报告\n\n核对了来源 ' + frozen.sources[0].id + ' 与冻结稿件 ' + frozen.packageDigest.slice(0,12) + '。'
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
  const governance=new Governance(storage);
  for (const [projectId,workspace] of [['eng',repo],['ops',articles]]) assert.equal(governance.command('owner',{
    version:1,commandId:'create-'+projectId,type:'CreateProject',projectId,payload:{title:projectId,workspace}}).verdict,'allow');
  storage.db.exec("UPDATE projects SET state='active'; INSERT INTO project_department(owner_id,project_id,department) VALUES ('owner','ops','operations')");
  const calls={engineer:0,reviews:[],writes:[]};
  const delivery=new EngineeringDelivery(storage.db,governance,'owner',()=>({kind:'codex',bin:'fixture'}),undefined,
    async (_agent,workspace,_prompt,_signal,_record,turn)=>{ calls.engineer++; turn.started(); await writeFile(join(workspace,'value.mjs'),'export default 1;'); return '已修复'; },
    undefined,{discover:options.discover});
  const config={writer:{kind:'codex',bin:'fixture'},reviewer:{kind:'codex',bin:'fixture'},
    runWriter:async (_agent,directory,prompt,signal)=>{calls.writes.push({directory,prompt,signal});
      if(options.writeBarrier) await options.writeBarrier(signal);
      await writeFile(join(directory,'final.md'),'# 复盘\n\n研发已做完'); return '{"title":"工程复盘"}';},
    runReviewer:async (_agent,prompt)=>{calls.reviews.push(prompt);return result(JSON.parse(prompt.split('\n冻结材料：\n').at(-1)));}};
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
      submitted={...input,editorial:undefined,workspace:options.discover ? 'auto' : 'main',operationId:request.operationId,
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

test('source edits after the work is done cannot enter a new handoff or pass another article review',async t=>{
  const {delivery,operations,input,jobs,repo,drafts}=await fixture(t);
  const assigned=await delivery.dispatch(input); await delivery.next(); assert.ok(delivery.close({reportId:assigned.reportId}));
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

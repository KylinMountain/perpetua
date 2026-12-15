import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { EngineeringDelivery } from '../dist/business/engineering/engineering-delivery.js';
import { IdeaExploration } from '../dist/business/lab/idea-exploration.js';
import { Governance } from '../dist/core/governance.js';
import { knowLeafSignals } from '../dist/core/knowleaf.js';
import { agentText, isRetryDirectory, Operations, parseTopics, retryDirectory } from '../dist/business/editorial/operations.js';
import { DshReviewTimedOut } from '../dist/core/agent-session-runner.js';
import { ContentSessionBlocked } from '../dist/core/content-session.js';
import { DshImageInputRejected } from '../dist/core/dsh-desktop.js';
import { acquireDepartmentQuota, callLimits, DepartmentUnavailable, setCallLimit } from '../dist/core/resource-budget.js';
import { Storage } from '../dist/core/storage.js';
import { PublicationOutcomeUnknown } from '../dist/business/editorial/wechat-publish.js';
import { cancelledPublicationDecisionsMigration } from '../dist/business/editorial/operations-publication-schema.js';
import { SecretaryAgent } from '../dist/core/secretary-agent.js';
import { WorkspaceRegistry } from '../dist/core/workspace-registry.js';
import { TicketIndex } from '../dist/core/tickets.js';
import { drainExecutionRoute } from '../dist/core/execution-protocol.js';

const at = (iso) => Date.parse(iso);
const signal = (externalId, occurredAt, extra = {}) => ({ source: 'x', externalId, action: 'repost',
  url: `https://x.com/a/status/${externalId}`, occurredAt: at(occurredAt), ...extra });
const topics = refs => JSON.stringify({ topics: [
  { title: '选题一', angle: '角度一', basis: [refs[0], 'invented'] },
  { title: '选题二', angle: '角度二', basis: [refs.at(-1)] },
  { title: '选题三', angle: '角度三', basis: refs },
], unread: [refs.at(-1), 'invented'] });
const promptRefs = prompt => [...new Set(prompt.match(/"ref":"(s\d+)"/g).map(match => match.slice(7, -1)))];
const reviewPackage = prompt => JSON.parse(prompt.split('\n冻结材料：\n').at(-1).split('\n\n材料到此为止')[0]);
// A review is one report for the Owner; the fixture names the frozen version it read.
const reviewMarkdown = frozen => '## 审稿报告\n\n受控审稿读了版本 ' + frozen.packageDigest.slice(0, 12) + '：第二段可以收紧。'
  + '\n\n- 开头先给场景再给数字，读者更容易进入。\n- 结尾的判断需要回扣来源里的原话，避免读者以为是作者推测。';
const reviewResult = (frozen, report = reviewMarkdown(frozen), overrides = {}) => JSON.stringify({
  version:1, reviewId:frozen.reviewId, packageDigest:frozen.packageDigest, status:'completed', report, ...overrides,
});
const incompleteReview = (frozen, diagnostic) => JSON.stringify({
  version:1, reviewId:frozen.reviewId, packageDigest:frozen.packageDigest, status:'incomplete', diagnostic,
});
const manualEvidence = (subject, publishedAt, mediaId, extra = {}) => ({ kind: 'manual', reference: 'owner-confirmation:test',
  receipt: { accountId: subject.accountId, articleId: subject.articleId, publishedAt, mediaId,
    note: 'Owner 在受控测试中核对了发表回执与草稿的关联。', ...extra } });
const nativeReceipt = (agent, turn, nativeSessionId) => {
  assert.ok(turn?.cwd, 'the invocation receives its registered cwd');
  turn.onNative?.({ backend: agent.kind, cwd: turn.cwd, nativeSessionId,
    capabilities: { persistent: true, historyReadable: false, resumable: true, openable: false, reason: 'fixture_native_history' } });
};

const fixturePublishAccount = 'wx0000000000000001';

async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'perpetua-operations-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storagePath = options.disk ? join(root, 'employee.sqlite') : ':memory:';
  const storage = await Storage.open(storagePath);
  t.after(() => { try { storage.close(); } catch { /* A restart test already closed this connection. */ } });
  const clock = { value: at('2026-11-26T00:30:00Z') };
  const now = () => clock.value;
  const kernel = new Governance(storage, { now });
  let serial = 0;
  const command = (type, payload, projectId = 'wechat') => {
    const current = kernel.status('owner').find(project => project.id === projectId);
    return kernel.command('owner', { version: 1, commandId: 'ops-' + ++serial, type, projectId,
      ...(current ? { expectedVersion: current.version } : {}), payload });
  };
  const workspace = options.workspaceRegistry ? join(root, 'content') : root;
  await mkdir(workspace, { recursive: true });
  assert.equal(command('CreateProject', { title: '公众号', workspace }).verdict, 'allow');
  assert.equal(command('ConfigureOwnerAttention', { intervalMs: 60_000, timeZone: 'Asia/Shanghai', dailyLimit: 3,
    maxDecisionsPerDigest: 5 }).verdict, 'allow');
  const prompts = [];
  const writes = [];
  const reviews = [];
  const config = {
    topicAgent: { kind: 'claude', bin: '/fixture/claude' }, writer: options.writer === null ? undefined : options.writer ?? { kind: 'claude', bin: '/fixture/claude' }, now,
    reviewer: options.reviewer === null ? undefined : options.reviewer ?? { kind: 'codex', bin: '/fixture/codex' }, 
    checkQuota: options.checkQuota,
    workspaces: options.workspaceRegistry ? new WorkspaceRegistry(storage.db, 'owner', { dataDirectory: join(root, 'data'), now }) : undefined,
    runAgent: options.runAgent ?? (async (_agent, prompt) => { prompts.push(prompt); return topics(promptRefs(prompt)); }),
    runPublish: options.runPublish && (async (...args) => ({ accountId: fixturePublishAccount, ...await options.runPublish(...args) })),
    dshTurnRunning: options.dshTurnRunning, dshStop: options.dshStop, dshStopTurn: options.dshStopTurn, observeDshTurn: options.observeDshTurn,
    runReviewer: options.runReviewer ?? (async (_agent, prompt) => { reviews.push(reviewPackage(prompt)); return reviewResult(reviewPackage(prompt)); }),
    runWriter: async (writer, directory, prompt, signal, record, turn) => {
      if (options.sources !== false) {
        await mkdir(join(directory, 'sources'), { recursive: true });
        await writeFile(join(directory, 'sources', 'source.md'), '受控测试来源：文章素材在测试中固定，不是实号内容验真。');
      }
      if (options.runWriter) return options.runWriter(writer, directory, prompt, signal, record, turn);
      writes.push({ directory, prompt });
      // Every write leaves something new behind, as a real writer would: a revision that changes nothing is a failure.
      await writeFile(join(directory, 'final.md'), '# 稿件 ' + writes.length);
      return '{"title":"成稿标题"}';
    },
  };
  const operations = new Operations(storage.db, kernel, 'owner', config);
  const choose = (reportId, optionId) => command('RecordProjectDirective', { kind: 'choose', sourceReportId: reportId, payload: { optionId } });
  return { root, storage, storagePath, kernel, operations, clock, prompts, writes, reviews, config, choose, command };
}

// Review-focused fixtures explicitly ask for a first review once the writer hands it to the Owner.
async function setupWithOwnerReview(t, options) {
  const run = await setup(t, options);
  const operations = run.operations;
  const tick = operations.writeChosenDrafts.bind(operations);
  const requested = new Set();
  operations.writeChosenDrafts = async (...args) => {
    const changed = await tick(...args);
    if (args[1]?.separateRecoveryAndReview) return changed;
    const ready = operations.overview().jobs.find(j=>j.reason==='owner_draft_ready' && j.state==='complete'
      && !requested.has(j.draftId) && j.revision===0);
    if (!ready) return changed;
    const result = await operations.requestReview({ draftId: ready.draftId });
    if (result.status!=='queued') return changed;
    requested.add(ready.draftId);
    return await tick(...args) || changed;
  };
  return run;
}

test('verified writer hands the draft to the Owner without invoking independent review', async t => {
  const run = await setup(t, { reviewer: null });
  const draft = run.operations.startDraftFromLinks({ projectId: 'wechat', operationId: 'owner-ready-fixture',
    urls: ['https://example.test/article'], title: 'A first draft' });
  assert.equal(draft.status, 'accepted');
  assert.ok(draft.ticketKey);
  assert.equal(await run.operations.writeChosenDrafts(),true);
  const state = run.operations.draftLifecycle(draft.draftId);
  assert.deepEqual([state.job.stage, state.job.state, state.job.reason], ['review', 'complete','owner_draft_ready']);
  const status = run.operations.draftStatus(draft.draftId);
  assert.deepEqual([status.status, status.statusNote], ['in_review', '写好了，等你看稿']);
  assert.equal(state.review,null);
  assert.equal(run.reviews.length,0);
  assert.equal(await run.operations.writeChosenDrafts(),false);
  assert.equal(run.kernel.departmentReports('owner',0).filter(r=>r.factKey.startsWith('wechat-ready-')).length,1);
  assert.match(run.kernel.departmentReports('owner',0).at(-1).summary,/写好了/);
});

test('Owner can approve the shown version for draft-box upload without independent review; edits fence approval', async t => {
  for (const changed of [false,true]) await t.test(changed ? 'changed source' : 'unchanged version', async t => {
    const uploads=[];
    const run=await setup(t,{ reviewer:null,runPublish:async (...args)=>{ uploads.push(args); return {mediaId:'draft-only',images:0}; },
      runWriter:async (_agent,directory)=>{
        await writeFile(join(directory,'final.md'),'# 已写好的正文');
        await writeFile(join(directory,'final.wx.html'),'<h1>已写好的正文</h1>');
        return '{"title":"已写好的正文"}';
      } });
    const {operations,kernel}=run;
    run.storage.db.prepare("INSERT INTO hosts(owner_id,alias,label,note,added_at) VALUES ('owner','fixture','Fixture','',1)").run();
    assert.equal(operations.setPublishHost('wechat','fixture',fixturePublishAccount),'ok');
    const draft=operations.startDraftFromLinks({ projectId:'wechat',operationId:'writer-direct-approval',
      urls:['https://example.test/article'],title:'Direct approval' });
    await operations.writeChosenDrafts();
    const report=kernel.departmentReports('owner',0).find(r=>r.factKey.startsWith('wechat-ready-'));
    assert.ok(report?.decision?.options.some(o=>o.id==='publish'));
    assert.equal(await operations.publishApproved(),false);
    assert.equal(run.choose(report.reportId,'publish').verdict,'allow');
    if (changed) await appendFile(join(operations.draftLifecycle(draft.draftId).draft.directory,'sources','source.md'),' changed');
    assert.equal(await operations.publishApproved(),true);
    assert.equal(uploads.length,changed?0:1);
    assert.equal(operations.draftLifecycle(draft.draftId).review,null);
    assert.equal(run.reviews.length,0);
    assert.equal(operations.draftLifecycle(draft.draftId).publication.publicArticle,null);
  });
});

test('the Owner may explicitly ask for optional review from the handoff', async t => {
  const run = await setup(t);
  const draft = run.operations.startDraftFromLinks({ projectId:'wechat', operationId:'explicit-review-from-ready',
    urls:['https://example.test/article'], title:'Review by choice' });
  await run.operations.writeChosenDrafts();
  const offer = run.kernel.departmentReports('owner',0).find(r=>r.factKey.startsWith('wechat-ready-'));
  assert.equal(run.reviews.length,0);
  assert.equal(run.choose(offer.reportId,'review').verdict,'allow');
  assert.equal(await run.operations.publishApproved(),true);
  assert.equal(run.operations.draftLifecycle(draft.draftId).review.state,'prepared');
  await run.operations.writeChosenDrafts();
  assert.equal(run.reviews.length,1);
  assert.equal(run.operations.draftLifecycle(draft.draftId).review.state,'passed');
  assert.equal(await run.operations.publishApproved(),false);
});

test('startup recovers a finished draft parked in an unrequested automatic review without repeating the writer', async t => {
  for (const preflight of [false,true]) await t.test(preflight ? 'old DSH preflight wait' : 'old pending job',async t=>{
    const run=await setup(t);
    const draft=run.operations.startDraftFromLinks({ projectId:'wechat',operationId:'old-automatic-review-wait',
      urls:['https://example.test/article'], title:'Already written' });
    assert.equal(await run.operations.writeChosenDrafts(undefined,{separateRecoveryAndReview:true}),true);
    const db=run.storage.db;
    if (preflight) {
      assert.equal((await run.operations.requestReview({draftId:draft.draftId})).status,'queued');
      db.prepare("UPDATE content_reviews SET state='waiting',request_digest=NULL,result_json=? WHERE draft_id=?")
        .run(JSON.stringify({reason:'review_backend_scope_unavailable',backend:'dsh'}),draft.draftId);
      db.prepare("UPDATE operations_draft_jobs SET state='waiting',reason='old review capability reason' WHERE draft_id=?").run(draft.draftId);
    } else {
      db.prepare("UPDATE operations_draft_jobs SET reason=NULL WHERE draft_id=?").run(draft.draftId);
    }
    const reopened=new Operations(db,run.kernel,'owner',run.config);
    assert.equal(await reopened.writeChosenDrafts(),true);
    assert.equal(run.writes.length,1);
    assert.equal(run.reviews.length,0);
    assert.equal(reopened.draftStatus(draft.draftId).status,'in_review');
    assert.equal(reopened.draftLifecycle(draft.draftId).review,null);
    assert.equal(await reopened.writeChosenDrafts(),false);
    assert.equal(run.kernel.departmentReports('owner',0).filter(r=>r.factKey.startsWith('wechat-ready-')).length,1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM content_reviews WHERE draft_id=?').get(draft.draftId).n,preflight?1:0);
  });
});

test('reading signals are pushed idempotently and grouped by the Owner local day', async t => {
  const { operations } = await setup(t);
  assert.deepEqual(operations.pushSignals({ signals: [signal('1', '2026-11-24T17:00:00Z'), signal('2', '2026-11-25T15:59:00Z'),
    signal('3', '2026-11-25T16:30:00Z')] }), { received: 3, updated: 0 });
  assert.deepEqual(operations.pushSignals({ signals: [signal('1', '2026-11-24T17:00:00Z', { text: '后来补上的正文' })] }),
    { received: 0, updated: 1 });
  const day = operations.signals('2026-11-25');
  assert.deepEqual(day.map(item => item.url.split('/').at(-1)), ['1', '2']);
  assert.equal(day[0].text, '后来补上的正文');
  assert.throws(() => operations.pushSignals({ signals: [signal('4', '2026-11-25T00:00:00Z', { url: 'file:///etc/passwd' })] }));
  assert.throws(() => operations.pushSignals({ signals: [] }));
});

test('daily topics keep their window while old used materials lead to the existing direct draft', async t => {
  const seen=[];
  const {operations,storage,clock,writes,command}=await setup(t,{runAgent:async (_agent,prompt)=>{
    const refs=promptRefs(prompt);
    seen.push(refs);
    if (!refs.includes('s1')) return topics(refs);
    const fixture=JSON.parse(topics(refs));
    fixture.topics[0]={title:'工单系统与 Agent',angle:'写技术落地',basis:['s1']};
    return JSON.stringify(fixture);
  }});
  assert.equal(command('ActivateCharter',{purpose:'Write from the archive',reportIntervalMs:60_000}).verdict,'allow');
  const original=signal('401','2026-11-25T23:00:00Z',{title:'旧帖子（收录时未整理标题）',text:'早期收录正文'});
  operations.pushSignals({signals:[original]});
  assert.equal((await operations.topicRound('wechat')).status,'recorded');
  clock.value+=3*86_400_000;
  operations.pushSignals({signals:[signal('402',new Date(clock.value-60_000).toISOString(),{title:'新素材'})]});
  assert.equal(operations.setSchedule('wechat','08:00'),true);
  assert.equal(await operations.runDueRounds(),true);
  assert.deepEqual(seen.at(-1),['s2'],'automatic round still uses only new readings inside 24 hours');

  storage.db.prepare("INSERT INTO reading_signals(owner_id,source,external_id,action,url,title,occurred_at,received_at) VALUES ('other','fixture','private','share','https://fixture.test/private','工单秘密',?,?)").run(clock.value,clock.value);
  const found=operations.browseMaterials({query:'工单'}).materials;
  assert.deepEqual(found.map(row=>row.ref),['s1']);
  assert.equal(found[0].title,original.title);
  assert.equal(found[0].relatedTopic,'工单系统与 Agent');
  const raw=operations.browseMaterials({});
  assert.deepEqual(raw.materials.map(item=>item.title),['新素材',original.title]);
  assert.ok(raw.materials.every(item=>item.relatedTopic===undefined),'unfiltered archive does not enrich titles using generated topics');

  const archive=operations.materialLinks([found[0].ref]);
  assert.deepEqual(archive.missing,[]);
  assert.equal(archive.materials[0].digest,found[0].digest);
  const request={projectId:'wechat',operationId:'write-archived',urls:[archive.materials[0].url],
    title:found[0].relatedTopic,angle:'写为什么工单回执不能靠猜'};
  const draft=operations.startDraftFromLinks(request);
  assert.equal(draft.status,'accepted',draft.reason);
  operations.pushSignals({signals:[{...original,text:'选完以后才补上的内容'}]});
  assert.notEqual(operations.materialLinks(['s1']).materials[0].digest,found[0].digest);
  assert.deepEqual(operations.startDraftFromLinks(request),draft);
  assert.equal(await operations.writeChosenDrafts(),true);
  await assert.rejects(readFile(join(writes[0].directory,'collection-materials.json')), {code:'ENOENT'});
  assert.match(writes[0].prompt,/https:\/\/x.com\/a\/status\/401/);
  assert.match(writes[0].prompt,/写为什么工单回执不能靠猜/);
  assert.doesNotMatch(writes[0].prompt,/角度：|选题：|sources\/ 必须|不要发布/,'a first draft carries only his words and the links');
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM operations_owner_briefs').get().n,1);
  operations.pushSignals({signals:Array.from({length:13},(_,i)=>signal('page-'+i,'2026-11-20T23:00:00Z',{title:'分页素材 '+i}))});
  const page=operations.browseMaterials({query:'分页素材'});
  const more=operations.browseMaterials({query:'分页素材',before:page.nextBefore});
  assert.equal(page.materials.length,12);
  assert.equal(more.materials.length,1);
  assert.equal(more.nextBefore,null);
  assert.equal(new Set([...page.materials,...more.materials].map(item=>item.ref)).size,13);
});

test('an original owner brief without a link goes through writing and independent review', async t => {
  const run=await setupWithOwnerReview(t,{sources:false});
  assert.equal(run.command('ActivateCharter',{purpose:'Write a firsthand article',reportIntervalMs:60_000}).verdict,'allow');
  const note='我实际用 Perpetua 派过工单。我想写工单如何让我少盯任务。';
  const draft=run.operations.startDraftFromLinks({projectId:'wechat',operationId:'original-only',
    title:'少盯工单', angle:'先讲亲身体验，再谈取舍',note});
  assert.equal(draft.status,'accepted',draft.reason);
  assert.equal(await run.operations.writeChosenDrafts(),true);
  assert.equal(run.writes.length,1);
  assert.match(run.writes[0].prompt,/写完用审稿 skill 审一遍，按审稿意见改好，再排版/);
  assert.ok(run.writes[0].prompt.includes(note));
  assert.equal(run.reviews.length,1);
  assert.equal(run.reviews[0].topic.ownerBrief,note);
  assert.deepEqual(run.reviews[0].sources,[]);
});

test('manual topic rounds read the rolling window and block on unusable output', async t => {
  const { operations, kernel, prompts, choose } = await setup(t);
  assert.deepEqual(await operations.topicRound('wechat'), { status: 'empty' });
  operations.pushSignals({ signals: [signal('1', '2026-11-25T00:29:59.999Z'), signal('2', '2026-11-25T00:30:00Z'),
    signal('3', '2026-11-26T00:30:00Z'), signal('4', '2026-11-26T00:30:00.001Z')] });
  const round = await operations.topicRound('wechat');
  assert.equal(round.status, 'recorded');
  assert.equal(round.day, '2026-11-26');
  assert.equal(round.items, 2);
  assert.deepEqual(promptRefs(prompts[0]), ['s2', 's3']);
  assert.deepEqual(round.topics[0].basis, ['s2']);
  const [notice, report] = kernel.departmentReports('owner', 0);
  assert.equal(notice.factKey, 'wechat-reading-window-expired');
  assert.match(notice.summary, /1 条未用于选题的收录已超出窗口/);
  assert.deepEqual([report.department, report.kind, report.urgency, report.factKey], ['operations', 'decision', 'now', 'wechat-topics-2026-11-26']);
  assert.deepEqual(report.decision.options.map(option => option.label), ['选题一', '选题二', '选题三']);
  assert.match(report.summary, /列了 3 个候选，推荐「选题一」「选题二」「选题三」/);
  assert.equal(kernel.secretaryFeed('owner', 0).pendingCount, 1);
  assert.deepEqual(await operations.topicRound('wechat'), { status: 'empty' });
  assert.deepEqual(operations.unconsumedReadings('wechat').map(item => item.ref), ['s1', 's4']);
  assert.equal(choose(report.reportId, report.decision.options[1].id).verdict, 'allow');
  // Every round stays reachable from the 选题 page, newest first, with the option the Owner chose.
  assert.deepEqual(kernel.topicRounds('owner').map(item => [item.factKey, item.state, item.chosenOptionId]),
    [['wechat-topics-2026-11-26', 'answered', report.decision.options[1].id]]);

  const broken = await setup(t, { runAgent: async () => 'not json' });
  broken.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
  const failed = await broken.operations.topicRound('wechat');
  assert.equal(failed.status, 'unparsed');
  assert.deepEqual(broken.operations.unconsumedReadings('wechat').map(item => item.ref), ['s1']);
  assert.deepEqual(broken.kernel.departmentReports('owner', 0).map(item => item.kind), ['blocked']);
});

test('topic rounds use the named channel operator runtime, instructions and current project memory',async t=>{
  const {operations,config,clock,prompts,command}=await setup(t);
  const team=operations.team, operator=team.resolveRecipient({role:'channel_operator'}).employee;
  assert.ok(team.save({id:operator.id,name:'选题同事',department:'operations',role:'channel_operator',runtime:'codex',instructions:'先查来源，再确认读者'}));
  assert.equal(command('CreateProject',{title:'私有项目',workspace:'/private-channel'},'private-channel').verdict,'allow');
  const memory={employeeId:operator.id,sourceRef:'channel:test',sourceDigest:'a'.repeat(64),validUntil:clock.value+86_400_000};
  assert.equal(team.memories.record({...memory,memoryId:'relevant',projectId:'wechat',text:'本项目读者需要清晰的操作步骤'}).status,'recorded');
  assert.equal(team.memories.record({...memory,memoryId:'private',projectId:'private-channel',text:'其它项目的秘密选题'}).status,'recorded');
  const actual=[];
  config.agentFor=(_step,preferred)=>({kind:preferred ?? 'claude',bin:'fixture'});
  config.runAgent=async(agent,prompt)=>{actual.push(agent.kind);prompts.push(prompt);return topics(promptRefs(prompt));};
  operations.pushSignals({signals:[signal('named-1','2026-11-25T01:00:00Z')]});
  await operations.topicRound('wechat');
  assert.equal(actual[0],'codex'); assert.match(prompts[0],/选题同事/); assert.match(prompts[0],/先查来源，再确认读者/);
  assert.match(prompts[0],/本项目读者需要清晰的操作步骤/); assert.doesNotMatch(prompts[0],/其它项目的秘密选题/);
  const first=operations.overview().topicRounds[0];
  assert.deepEqual([first.operatorEmployeeId,first.operatorName,first.operatorRuntime],[operator.id,'选题同事','codex']);
  assert.ok(team.memories.withdraw({employeeId:operator.id,memoryId:'relevant'}));
  operations.pushSignals({signals:[signal('named-2','2026-11-26T00:20:00Z')]});
  await operations.topicRound('wechat');
  assert.doesNotMatch(prompts[1],/本项目读者需要清晰的操作步骤/);
  assert.equal(operations.overview().channelActions[0].snapshot.memories.length,0);
});

test('a disabled channel default cannot start topics or be bypassed after asynchronous quota admission',async t=>{
  let operations,checks=0;
  const context=await setup(t,{checkQuota:async()=>{
    checks++;
    const employee=operations.team.resolveRecipient({role:'channel_operator'}).employee;
    assert.equal(operations.team.setStatus({employeeId:employee.id,status:'suspended',expectedVersion:employee.version}).status,'updated');
  }});
  operations=context.operations;
  operations.pushSignals({signals:[signal('disabled-channel','2026-11-25T01:00:00Z')]});
  assert.equal((await operations.topicRound('wechat')).status,'unparsed');
  assert.equal(checks,1); assert.equal(context.prompts.length,0); assert.equal(operations.overview().channelActions.length,0);
  operations.team.save({name:'其它渠道同事',department:'operations',role:'channel_operator',runtime:'claude',instructions:''});
  assert.equal((await operations.topicRound('wechat')).status,'unavailable','an inactive configured default is not silently replaced');
  operations.setSchedule('wechat','08:00');
  assert.equal(await operations.runDueRounds(),false);
  assert.equal(operations.overview().schedules[0].lastRunDay,null); assert.equal(checks,1);
});

test('draft upload and existing followup retain named channel ownership while legacy rows stay unrecorded',async t=>{
  const uploads=[];
  const {operations,storage,kernel,clock,choose}=await setup(t,{
    runWriter:async(_writer,directory)=>{
      const staged=storage.db.prepare(`SELECT t.key FROM tickets t JOIN operations_drafts d
        ON d.owner_id=t.owner_id AND d.directive_id=t.record_id
        WHERE t.owner_id='owner' AND t.record_kind='draft' AND d.directory=?`).get(directory);
      assert.equal(staged?.key,'WW-00001','the ticket exists before calling the writer');
      await writeFile(join(directory,'final.md'),'# 渠道稿件');
      await writeFile(join(directory,'final.wx.html'),'<p>渠道稿件</p>');
      return '{"title":"渠道稿件"}';
    },
    runPublish:async(...args)=>{uploads.push(args);return {mediaId:'named-channel-media',images:0};},
  });
  storage.db.prepare("INSERT INTO hosts(owner_id,alias,label,note,added_at) VALUES ('owner','channel-host','渠道主机','',1)").run();
  assert.equal(operations.setPublishHost('wechat','channel-host',fixturePublishAccount),'ok');
  operations.pushSignals({signals:[signal('channel-upload','2026-11-25T01:00:00Z')]});
  const round=await operations.topicRound('wechat'); assert.equal(choose(round.report.reportId,'topic-1').verdict,'allow');
  await operations.writeChosenDrafts();
  assert.equal(choose(kernel.departmentReports('owner',0).at(-1).reportId,'publish').verdict,'allow');
  const employeeId=operations.team.resolveRecipient({role:'channel_operator'}).employeeId;
  const status=value=>operations.team.setStatus({employeeId,status:value,expectedVersion:operations.team.employee(employeeId).version});
  status('suspended'); assert.equal(await operations.publishApproved(),false); assert.equal(uploads.length,0);
  status('active'); assert.equal(await operations.publishApproved(),true); assert.equal(uploads.length,1);
  const publication=operations.overview().publications[0];
  assert.deepEqual([publication.operatorEmployeeId,publication.operatorRuntime],[employeeId,'wechat-publish']);
  // Each draft is a ticket of its project; in the 草稿箱 it waits for him, published publicly it is Done.
  const tickets=new TicketIndex(storage.db,'owner');
  assert.equal(tickets.indexDepartmentRecords(),0,'catch-up does not add another ticket');
  const draft=()=>operations.drafts().find(row=>row.directiveId===publication.draftId);
  assert.deepEqual([draft().ticketKey,draft().statusLabel,draft().statusNote],['WW-00001','In Review','在草稿箱，等你群发（要改就说）']);
  assert.equal(operations.overview().jobs.find(row=>row.draftId===publication.draftId).ticketKey,'WW-00001');
  const subject={projectId:'wechat',draftId:publication.draftId,accountId:fixturePublishAccount,articleId:'321_1'};
  assert.ok(operations.followup.link({...subject,publishedAt:clock.value,cohort:'news',windowPolicy:'elapsed',
    evidence:manualEvidence(subject,clock.value,'named-channel-media')}));
  assert.deepEqual([draft().statusLabel,draft().statusNote],['Done','已发布']);
  clock.value+=6*3_600_000;
  status('suspended'); assert.equal(await operations.followup.due(),false);
  assert.equal(operations.overview().reviews.find(row=>row.hours===6).state,'pending');
  status('active'); assert.equal(await operations.followup.due(),true);
  const reviewed=operations.overview().reviews.find(row=>row.hours===6);
  assert.deepEqual([reviewed.operatorEmployeeId,reviewed.operatorRuntime,reviewed.state],[employeeId,'article-followup','missing']);
  storage.db.prepare('INSERT INTO article_links VALUES (?,?,?,?,?,?,?,?)').run('owner','wechat','legacy-channel','legacy-digest','legacy-account','322_1',clock.value-86_400_000,'news');
  storage.db.prepare("INSERT INTO article_windows VALUES (?,?,6,?,'observed',?,'legacy-source',?,NULL)").run('owner','legacy-channel',clock.value-1000,15,clock.value);
  assert.equal(operations.overview().reviews.find(row=>row.draftId==='legacy-channel').operatorEmployeeId,null);
});

test('a deferred upload does not stop later hold and revise decisions', async t => {
  const uploads = [];
  const { operations, storage, kernel, clock, choose } = await setupWithOwnerReview(t, {
    runWriter: async (_agent, dir) => {
      await writeFile(join(dir, 'final.md'), '# Fixture');
      await writeFile(join(dir, 'final.wx.html'), '<p>Fixture</p>');
      return '{"title":"Fixture"}';
    },
    runPublish: async (_host, dir) => { uploads.push(dir); return { mediaId: 'first-upload', images: 0 }; },
  });
  storage.db.prepare("INSERT INTO hosts(owner_id,alias,label,note,added_at) VALUES ('owner','test','Test','',1)").run();
  operations.setPublishHost('wechat','test',fixturePublishAccount);
  const drafts = [];
  for (const choice of ['publish', 'hold', 'revise']) {
    clock.value++;
    const draft = operations.startDraftFromLinks({ projectId: 'wechat', urls: ['https://example.org/' + choice] });
    assert.equal(draft.status, 'accepted');
    assert.equal(await operations.writeChosenDrafts(), true);
    const report = kernel.departmentReports('owner', 0).findLast(item => item.decision?.options.some(o => o.id === 'publish'));
    assert.ok(report);
    assert.equal(choose(report.reportId, choice).verdict, 'allow');
    drafts.push(draft.draftId);
  }
  const statusRow = id => operations.draftLifecycle(id).publication.phase;
  const employeeId = operations.team.resolveRecipient({ role: 'channel_operator' }).employeeId;
  const status = value => operations.team.setStatus({ employeeId, status: value, expectedVersion: operations.team.employee(employeeId).version });
  status('suspended');
  assert.equal(await operations.publishApproved(), true);
  assert.equal(statusRow(drafts[0]), 'awaiting_upload_approval', 'the original approval is kept');
  assert.equal(statusRow(drafts[1]), 'held');
  assert.equal(await operations.publishApproved(), true);
  assert.equal(statusRow(drafts[2]), 'revising');
  assert.equal(await operations.publishApproved(), false);
  assert.deepEqual(uploads, []);
  status('active');
  assert.equal(await operations.publishApproved(), true);
  assert.equal(statusRow(drafts[0]), 'draft_uploaded');
  assert.equal(uploads.length, 1);
});

test('only the current uploaded revision can be confirmed or linked as the public article', async t => {
  let version = 0;
  const { operations, storage, kernel, clock, choose } = await setup(t, {
    runWriter: async (_agent, dir) => {
      version++;
      await writeFile(join(dir, 'final.md'), '# Fixture ' + version);
      await writeFile(join(dir, 'final.wx.html'), '<p>Fixture ' + version + '</p>');
      return JSON.stringify({ title: 'Fixture ' + version });
    },
    runPublish: async () => ({ mediaId: 'box-versioned', accountId: 'wx0000000000000001', images: 0 }),
  });
  storage.db.prepare("INSERT INTO hosts(owner_id,alias,label,note,added_at) VALUES ('owner','test','Test','',1)").run();
  operations.setPublishHost('wechat','test',fixturePublishAccount);
  const draft = operations.startDraftFromLinks({ projectId: 'wechat', urls: ['https://example.org/versioned'] });
  assert.equal(draft.status, 'accepted');
  const id = draft.draftId;
  assert.equal(await operations.writeChosenDrafts(), true);
  const approve = () => choose(kernel.departmentReports('owner', 0).findLast(item => item.decision?.options.some(o => o.id === 'publish')).reportId, 'publish');
  assert.equal(approve().verdict, 'allow');
  assert.equal(await operations.publishApproved(), true);
  assert.equal(operations.draftLifecycle(id).draft.canConfirmPublication, true);
  assert.equal(operations.reviseDraft({ draftId: id, note: 'Update the introduction.' }), true);
  clock.value++;
  assert.equal(await operations.writeChosenDrafts(), true);
  assert.equal(operations.draftLifecycle(id).job.revision, 1);
  assert.equal(operations.overview().publications[0].uploadedRevision, 0);
  assert.equal(operations.draftLifecycle(id).draft.canConfirmPublication, false);
  assert.equal(operations.confirmPublication({ draftId: id }), false);
  const link = accountId => {
    const subject = { projectId: 'wechat', draftId: id, accountId, articleId: '123_1' };
    return operations.followup.link({ ...subject, publishedAt: clock.value, cohort: 'fixture',
      evidence: manualEvidence(subject, clock.value, 'box-versioned') });
  };
  assert.equal(link('wx0000000000000001'), false, 'earlier version cannot label the newer manuscript public through link evidence either');
  assert.equal(approve().verdict, 'allow');
  assert.equal(await operations.publishApproved(), true);
  assert.equal(operations.overview().publications[0].uploadedAccountId, 'wx0000000000000001');
  assert.equal(operations.draftLifecycle(id).draft.canConfirmPublication, true);
  assert.equal(link('wx0000000000000002'), false, 'a known different account cannot attach evidence even with a matching media id');
  assert.equal(operations.confirmPublication({ draftId: id }), true);
  const recorded = storage.db.prepare('SELECT uploaded_revision,media_id,account_id FROM operations_publication_confirmations WHERE owner_id=? AND draft_id=?')
    .get('owner', id);
  assert.deepEqual({ ...recorded }, { uploaded_revision: 1, media_id: 'box-versioned', account_id: 'wx0000000000000001' });
  assert.equal(link('wx0000000000000001'), true, 'matching evidence can enrich an already confirmed exact upload');
});

test('a lost remote receipt or process restart leaves the upload unresolved without re-offering it', async t => {
  for (const scenario of ['transport', 'startup']) await t.test(scenario, async t => {
    let remoteCalls = 0;
    const run = await setup(t, {
      runWriter: async (_agent, dir) => {
        await writeFile(join(dir, 'final.md'), '# Posted');
        await writeFile(join(dir, 'final.wx.html'), '<p>Posted</p>');
        return '{"title":"Posted"}';
      },
      runPublish: async () => {
        remoteCalls++;
        throw new PublicationOutcomeUnknown('fake remote accepted the draft and lost the reply');
      },
    });
    const { operations, storage, kernel, config, choose } = run;
    storage.db.prepare("INSERT INTO hosts(owner_id,alias,label,note,added_at) VALUES ('owner','test','Test','',1)").run();
    operations.setPublishHost('wechat','test',fixturePublishAccount);
    const draft = operations.startDraftFromLinks({ projectId: 'wechat', urls: ['https://example.org/outcome'] });
    assert.equal(draft.status, 'accepted');
    assert.equal(await operations.writeChosenDrafts(), true);
    const approved = kernel.departmentReports('owner', 0).findLast(item => item.decision?.options.some(o => o.id === 'publish'));
    assert.equal(choose(approved.reportId, 'publish').verdict, 'allow');
    if (scenario === 'startup') {
      storage.db.prepare("UPDATE operations_publications SET state='publishing' WHERE owner_id='owner' AND draft_id=?").run(draft.draftId);
    } else {
      assert.equal(await operations.publishApproved(), true);
    }
    const afterRestart = new Operations(storage.db, kernel, 'owner', config);
    const status = afterRestart.draftLifecycle(draft.draftId);
    assert.equal(status.publication.phase, 'upload_outcome_unknown');
    assert.equal(status.draft.statusNote, '草稿箱上传结果待核对，不会重推');
    assert.equal(kernel.departmentReports('owner', 0).at(-1).kind, 'blocked');
    assert.equal(await afterRestart.publishApproved(), false);
    assert.equal(afterRestart.reviseDraft({ draftId: draft.draftId, note: 'Not another upload.' }), false);
    assert.equal(afterRestart.retryDraft(draft.draftId, true), false);
    assert.equal(afterRestart.confirmPublication({ draftId: draft.draftId }), false);
    assert.equal(remoteCalls, scenario === 'transport' ? 1 : 0);
  });
});

test('the authenticated Owner can reconcile the exact unknown draft-box upload without sending anything', async t => {
  for (const resolution of ['applied','not_applied']) await t.test(resolution, async t => {
    let remoteCalls = 0, write = 0;
    const accountId = 'wx0000000000000001', mediaId = 'box-upload-checked';
    const run = await setup(t,{
      runWriter: async (_agent,dir) => {
        const title = 'Fixture ' + ++write;
        await writeFile(join(dir,'final.md'),'# ' + title);
        await writeFile(join(dir,'final.wx.html'),'<p>' + title + '</p>');
        return JSON.stringify({ title });
      },
      runPublish: async (_host,_dir,attempt) => {
        if (++remoteCalls === 1) return { mediaId,accountId,images:0 };
        assert.equal(attempt.updateMediaId,mediaId);
        assert.equal(attempt.expectedAccountId,accountId);
        throw new PublicationOutcomeUnknown('simulated unknown update');
      },
    });
    const { operations, kernel, storage, clock, choose, config } = run;
    storage.db.prepare("INSERT INTO hosts(owner_id,alias,label,note,added_at) VALUES ('owner','test','Test','',1)").run();
    assert.equal(operations.setPublishHost('wechat','test',fixturePublishAccount),'ok');
    const draft = operations.startDraftFromLinks({ projectId:'wechat',urls:['https://example.org/reconcile'] });
    const draftId = draft.draftId;
    const approve = () => {
      const report = kernel.departmentReports('owner',0).findLast(item => item.decision?.options.some(o => o.id === 'publish'));
      assert.equal(choose(report.reportId,'publish').verdict,'allow');
      return report.reportId;
    };
    assert.equal(await operations.writeChosenDrafts(),true);
    const previousReport = approve();
    assert.equal(await operations.publishApproved(),true);
    assert.equal(operations.reviseDraft({ draftId, note:'Change the second paragraph.' }),true);
    clock.value++;
    assert.equal(await operations.writeChosenDrafts(),true);
    const reportId = approve();
    assert.equal(await operations.publishApproved(),true);
    const restarted = new Operations(storage.db,kernel,'owner',config);
    const server = controlServer(kernel,{ ownerId:'owner',token:'reconciliation-test',operations:restarted });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = 'http://127.0.0.1:' + server.address().port + '/v1/operations';
    const valid = { 'Content-Type':'application/json', Authorization:'Bearer reconciliation-test' };
    const post = (input,headers=valid) => fetch(base+'/reconcile-upload',{ method:'POST',headers,body:JSON.stringify(input) });
    const context = async () => (await (await fetch(base+'/drafts/'+draftId+'/lifecycle',{ headers:valid })).json());
    const { pendingUploadCheck:pending } = await context();
    assert.equal(pending.reportId,reportId);
    assert.deepEqual([pending.attempt.host,pending.attempt.revision,pending.attempt.accountId,pending.attempt.mediaId,pending.attempt.provenance],
      ['test',1,accountId,mediaId,'at_launch']);
    assert.match(pending.attempt.digest,/^[a-f0-9]{64}$/);
    const input = { draftId,reportId,accountId,checkedRemoteAfterExit:true,evidence:'Checked version 2 after completion',outcome:resolution,
      ...(resolution === 'applied' ? {mediaId} : {}) };
    assert.equal((await post(input,{'Content-Type':'application/json'})).status,401);
    assert.equal((await post({...input,checkedRemoteAfterExit:false})).status,400);
    assert.equal((await post({...input,reportId:previousReport})).status,409);
    assert.equal((await (await post({...input,accountId:'wx0000000000000002'})).json()).reason,'upload_account_mismatch');
    if (resolution === 'applied') {
      assert.equal((await (await post({...input,mediaId:'not-the-same-draft'})).json()).reason,'upload_media_id_mismatch');
      storage.db.prepare('UPDATE operations_draft_jobs SET revision=2 WHERE owner_id=? AND draft_id=?').run('owner',draftId);
      assert.equal((await (await post(input)).json()).reason,'upload_revision_not_proven');
      storage.db.prepare('UPDATE operations_draft_jobs SET revision=1 WHERE owner_id=? AND draft_id=?').run('owner',draftId);
    }
    if (resolution === 'applied' && process.env.PERPETUA_PLAYWRIGHT_MODULE) {
      const { chromium } = await import(process.env.PERPETUA_PLAYWRIGHT_MODULE);
      const browser = await chromium.launch({ executablePath:process.env.PERPETUA_BROWSER_EXECUTABLE });
      try {
        const page = await browser.newPage();
        page.setDefaultTimeout(8_000);
        await page.goto(new URL('/#/article/'+draftId,base).href);
        await page.locator('#token').fill('reconciliation-test');
        await page.getByRole('button',{ name:'连接',exact:true }).click();
        await page.getByRole('button',{ name:'核对草稿箱上传结果',exact:true }).click();
        const dialog = page.getByRole('dialog',{ name:'登记公众号草稿箱核对结果' });
        await dialog.getByLabel('核对结果').selectOption('applied');
        assert.equal(await dialog.getByLabel('核对的公众号 AppID').inputValue(),accountId);
        assert.equal(await dialog.getByLabel('草稿媒体 ID').inputValue(),mediaId);
        await dialog.getByLabel('核对依据').fill(input.evidence);
        await dialog.getByRole('checkbox').check();
        await dialog.getByRole('button',{ name:'登记核对结果' }).click();
        await page.getByText(/已核对进入草稿箱/).waitFor();
        await page.getByRole('button',{ name:'确认已发表',exact:true }).waitFor();
      } finally { await browser.close(); }
    }
    const first = await post(input);
    assert.equal(first.status,200);
    const receipt = await first.json();
    assert.deepEqual(await (await post(input)).json(),receipt);
    assert.equal((await post({...input,evidence:'contradictory replacement'})).status,409);
    assert.equal((await context()).pendingUploadCheck,undefined);
    assert.equal((await context()).previousUploadCheck.outcome,resolution);
    assert.equal((await context()).publication.phase,resolution === 'applied' ? 'draft_uploaded' : 'held');
    assert.equal((await context()).draft.canConfirmPublication,resolution === 'applied');
    assert.equal((await context()).draft.publicationConfirmedAt,null);
    const saved = storage.db.prepare('SELECT body FROM operations_upload_reconciliations WHERE owner_id=? AND draft_id=?').get('owner',draftId);
    const evidence = JSON.parse(saved.body);
    assert.equal(evidence.source,'owner_attested');
    assert.deepEqual(evidence.attempt,pending.attempt);
    assert.equal(evidence.validation.evidence,input.evidence);
    assert.throws(() => storage.db.exec('UPDATE operations_upload_reconciliations SET recorded_at=0'),/immutable/);
    const original = restarted.overview().publications.find(row => row.draftId === draftId);
    assert.equal(original.uploadedRevision,resolution === 'applied' ? 1 : 0,'a refused replacement preserves the previous receipt');
    assert.equal(original.mediaId,mediaId);
    assert.equal(await restarted.publishApproved(),false,'reconciliation never reuses the old authorization');
    if (resolution === 'not_applied') {
      storage.db.prepare("UPDATE operations_publications SET state='waiting' WHERE owner_id=? AND draft_id=?").run('owner',draftId);
      assert.equal(await restarted.publishApproved(),false,'even a stale queue entry cannot reuse a reconciled approval');
    }
    assert.equal(remoteCalls,2);
    assert.equal(storage.db.prepare('SELECT count(*) AS n FROM operations_publication_confirmations').get().n,0);
  });
});

test('the Owner can finish uploaded draft tickets from the workbench or by telling the secretary they went out', async t => {
  const { root, operations, storage, kernel, clock } = await setup(t);
  const tickets = new TicketIndex(storage.db, 'owner');
  const insertDraft = storage.db.prepare("INSERT INTO operations_drafts VALUES ('owner','wechat',?,'topic','option','written',?,?,?,?)");
  const insertUpload = storage.db.prepare(`INSERT INTO operations_publications
    (owner_id,draft_id,project_id,report_id,state,media_id,created_at,finished_at)
    VALUES ('owner',?,'wechat',?,?,?,?,?)`);
  for (const [draftId, title, state, mediaId] of [
    ['draft-workbench', '看板稿件', 'published', 'box-workbench'],
    ['draft-secretary', '秘书稿件', 'published', 'box-secretary'],
    ['draft-never-uploaded', '未上传稿件', 'waiting', null],
    ['draft-uploading', '上传中稿件', 'publishing', 'box-previous'],
  ]) {
    insertDraft.run(draftId, root, clock.value, clock.value, title);
    insertUpload.run(draftId, 'upload-' + draftId, state, mediaId, clock.value, clock.value);
    tickets.open({ projectId: 'wechat', department: 'operations', title, recordKind: 'draft', recordId: draftId });
  }
  storage.db.prepare("INSERT INTO draft_approvals VALUES ('owner','upload-draft-workbench','draft-digest',NULL)").run();
  const delivery = new EngineeringDelivery(storage.db, kernel, 'owner', () => undefined, undefined, undefined, () => clock.value);
  const config = { ownerId: 'owner', token: 'test-confirm-publication', operations, delivery };
  const server = controlServer(kernel, config);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/v1';
  const headers = { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' };
  const confirm = (draftId, auth = headers) => fetch(base + '/operations/confirm-publication', {
    method: 'POST', headers: auth, body: JSON.stringify({ draftId }),
  });
  assert.equal((await confirm('draft-workbench', {})).status, 401);
  assert.equal((await confirm('draft-never-uploaded')).status, 409);
  assert.equal((await confirm('draft-uploading')).status, 409);
  assert.deepEqual(delivery.board({ drafts: operations.drafts(-1) }).filter(card => card.canConfirmPublication)
    .map(card => card.key).sort(), ['WW-00001', 'WW-00002']);
  clock.value += 10_000;
  if (process.env.PERPETUA_PLAYWRIGHT_MODULE) {
    const { chromium } = await import(process.env.PERPETUA_PLAYWRIGHT_MODULE);
    const browser = await chromium.launch({ executablePath: process.env.PERPETUA_BROWSER_EXECUTABLE });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(8_000);
      await page.goto(new URL('/#/tickets', base).href);
      await page.locator('#token').fill(config.token);
      await page.getByRole('button', { name: '连接', exact: true }).click();
      await page.locator('.board-column.in_review').getByRole('link', { name: /看板稿件/ }).click();
      await page.getByRole('button', { name: '确认已发表', exact: true }).waitFor();
      await page.locator('.sidebar').getByRole('link', { name: /工单/ }).click();
      await page.getByRole('button', { name: '确认 WW-00001 已发表', exact: true }).click();
      await page.locator('#approval button[value="apply"]').click();
      await page.locator('.board-column.done').getByRole('link', { name: /看板稿件/ }).waitFor();
    } finally { await browser.close(); }
  } else {
    assert.equal((await confirm('draft-workbench')).status, 200);
  }
  const firstConfirmation = clock.value;
  clock.value += 10_000;
  assert.equal((await confirm('WW-00001')).status, 200);
  const getCard = async key => (await (await fetch(base + '/tickets', { headers })).json()).cards.find(card => card.key === key);
  const first = await getCard('WW-00001');
  assert.deepEqual([first.status, first.statusNote, first.updatedAt, first.canConfirmPublication], ['done', '你已确认发表', firstConfirmation, undefined]);

  const workspace = join(root, 'secretary');
  const secretary = new SecretaryAgent(storage.db, kernel, 'owner', {
    workspace, operations, now: () => clock.value, agent: () => ({ kind: 'codex', bin: '/fixture/secretary' }),
    turn: async () => {
      const tool = (...args) => new Promise((resolve, reject) => execFile(join(workspace, 'perpetua'), args, (error, stdout) => {
        if (error) reject(error); else resolve(stdout);
      }));
      assert.match(await tool('drafts'), /WW-00002.*秘书稿件.*In Review/);
      return { text: await tool('confirm-publication', 'WW-00002'), sessionId: 'fixture-secretary' };
    },
  });
  const messageId = secretary.say('WW-00002 已经发表了');
  assert.equal(await secretary.answerNext(), true);
  assert.match(secretary.messages(1)[0].reply, /工单已完成（Done）/);
  assert.equal((await getCard('WW-00002')).status, 'done');
  assert.equal(storage.db.prepare('SELECT secretary_message_id FROM operations_publication_confirmations WHERE draft_id=?')
    .get('draft-secretary').secretary_message_id, messageId);
  assert.equal(operations.overview().publications.find(item => item.draftId === 'draft-workbench').phase, 'public_published');
  assert.equal(operations.followup.publication('draft-workbench'), null);
  assert.deepEqual(operations.followup.reviews(), []);
  assert.equal(operations.retryDraft('draft-workbench'), false);

  const subject = { projectId: 'wechat', draftId: 'draft-workbench', accountId: 'demo', articleId: '123_1' };
  assert.equal(operations.followup.link({ ...subject, publishedAt: clock.value, cohort: 'news',
    evidence: manualEvidence(subject, clock.value, 'box-workbench') }), true);
  assert.equal((await getCard('WW-00001')).statusNote, '已发布');
  assert.deepEqual(operations.followup.reviews().map(row => row.hours), [168, 72, 24]);
});

test('a topic round shows every candidate, which ones are recommended, and why the rest of the day was left out', async t => {
  const reply = refs => JSON.stringify({ topics: [
    ...['一', '二', '三', '四', '五', '六'].map((n, index) => ({ title: '选题' + n, angle: '角度' + n, basis: [refs[index % refs.length]], recommended: index === 1 || index === 4 })),
  ], skipped: [{ ref: refs.at(-1), reason: '只是转发，没有内容' }, { ref: refs[0], reason: '已经是候选的依据' }, { ref: 'invented', reason: 'x' }] });
  const { operations, kernel, prompts } = await setup(t, { runAgent: async (_agent, prompt) => { prompts.push(prompt); return reply(promptRefs(prompt)); } });
  operations.pushSignals({ signals: ['1', '2', '3', '4', '5', '6', '7'].map(id => signal(id, '2026-11-25T01:00:00Z', { title: '收录' + id })) });
  const round = await operations.topicRound('wechat');
  assert.equal(round.status, 'recorded');
  assert.match(prompts[0], /都列出来作为候选，不要只挑几个/);
  assert.match(prompts[0], /老板会看到全部候选，自己决定写哪个/);
  const [report] = kernel.departmentReports('owner', 0);
  assert.deepEqual(report.decision.options.map(option => option.label), ['选题一', '选题二', '选题三', '选题四', '选题五', '选题六']);
  assert.deepEqual(report.decision.options.filter(option => option.cost.startsWith('推荐')).map(option => option.id), ['topic-2', 'topic-5']);
  assert.equal(report.decision.recommendedOptionId, 'topic-2');
  assert.match(report.summary, /列了 6 个候选，推荐「选题二」「选题五」/);
  assert.match(report.summary, /没写成候选的 1 条：收录7（只是转发，没有内容）/);
  assert.deepEqual(round.skipped.map(item => item.reason), ['只是转发，没有内容'], 'refs already used, and made-up refs, are dropped');
  assert.deepEqual(parseTopics(JSON.stringify({ topics: [1, 2, 3, 4].map(n => ({ title: 't' + n, angle: 'a', basis: ['s1'] })) }), [{ ref: 's1' }])
    .topics.map(topic => topic.recommended), [true, true, true, false], 'without flags the first three stand as the recommendation');
});

test('the channel schedule reads the rolling window once per local day', async t => {
  const { operations, clock, prompts, kernel } = await setup(t);
  operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z'), signal('2', '2026-11-25T16:15:00Z')] });
  assert.equal(operations.setSchedule('missing', '07:30'), false);
  assert.equal(operations.setSchedule('wechat', '08:45'), true);
  assert.equal(await operations.runDueRounds(), false);
  clock.value = at('2026-11-26T00:46:00Z');
  operations.pushSignals({ signals: [signal('expired', '2026-11-25T00:45:59.999Z')] });
  assert.equal(await operations.runDueRounds(), true);
  assert.deepEqual(prompts.map(promptRefs), [['s1', 's2']]);
  operations.pushSignals({ signals: [signal('3', '2026-11-26T00:47:00Z')] });
  clock.value += 60_000;
  assert.equal(await operations.runDueRounds(), false);
  assert.equal(operations.overview().schedules[0].lastRunDay, '2026-11-26');
  clock.value += 86_400_000;
  assert.equal(await operations.runDueRounds(), true);
  assert.deepEqual(prompts.map(promptRefs), [['s1', 's2'], ['s4']]);
  assert.deepEqual(kernel.departmentReports('owner', 0).map(report => report.factKey),
    ['wechat-reading-window-expired', 'wechat-topics-2026-11-26-auto', 'wechat-topics-2026-11-27-auto']);
  assert.deepEqual(operations.overview().topicRounds.map(round => round.taskRef),
    ['topics:wechat:2026-11-27-auto', 'topics:wechat:2026-11-26-auto']);
  assert.equal(operations.setSchedule('wechat', null), true);
  assert.deepEqual(operations.overview().schedules, []);
});

test('a restart before the scheduled local minute does not run today\'s round early', async t => {
  const { operations, storage, clock, prompts } = await setup(t);
  operations.pushSignals({ signals: [signal('1', '2026-12-07T16:00:00Z')] });
  assert.equal(operations.setSchedule('wechat', '07:30'), true);
  // The last completed round was the previous local day; the daemon restarts at 01:35 local.
  storage.db.prepare("UPDATE operations_schedules SET last_run_day='2026-12-07'").run();
  clock.value = at('2026-12-07T17:35:00Z');
  assert.equal(await operations.runDueRounds(), false);
  assert.equal(operations.overview().schedules[0].lastRunDay, '2026-12-07');
  assert.equal(prompts.length, 0);
  assert.equal(operations.overview().topicRounds.length, 0);
  // The real 07:30 local round still runs, once.
  clock.value = at('2026-12-07T23:30:00Z');
  assert.equal(await operations.runDueRounds(), true);
  assert.equal(operations.overview().schedules[0].lastRunDay, '2026-12-08');
  assert.deepEqual(operations.overview().topicRounds.map(round => round.taskRef), ['topics:wechat:2026-12-08-auto']);
  clock.value += 60_000;
  assert.equal(await operations.runDueRounds(), false);
  assert.equal(prompts.length, 1);
});

test('a service that starts after the scheduled minute catches today\'s round up', async t => {
  const { operations, storage, clock, prompts } = await setup(t);
  operations.pushSignals({ signals: [signal('1', '2026-12-07T23:00:00Z')] });
  assert.equal(operations.setSchedule('wechat', '07:30'), true);
  storage.db.prepare("UPDATE operations_schedules SET last_run_day='2026-12-07'").run();
  clock.value = at('2026-12-08T01:00:00Z');
  assert.equal(await operations.runDueRounds(), true);
  assert.equal(operations.overview().schedules[0].lastRunDay, '2026-12-08');
  assert.deepEqual(operations.overview().topicRounds.map(round => round.taskRef), ['topics:wechat:2026-12-08-auto']);
  assert.equal(prompts.length, 1);
});

test('an unavailable department leaves the scheduled day owed instead of marked as run', async t => {
  const run = await setup(t, { runAgent: async () => {
    throw new ContentSessionBlocked('session_busy');
  } });
  run.operations.pushSignals({ signals: [signal('1', '2026-11-26T00:00:00Z')] });
  assert.equal(run.operations.setSchedule('wechat', '08:00'), true);
  assert.equal(await run.operations.runDueRounds(), false);
  assert.equal(run.operations.overview().schedules[0].lastRunDay, null);
  run.clock.value += 6_000;
  assert.equal(await run.operations.runDueRounds(), false);
  assert.equal(run.operations.overview().schedules[0].lastRunDay, null);
});

test('a scheduled round that produced no usable result stays owed and is retried later', async t => {
  let calls = 0;
  const run = await setup(t, { runAgent: async () => { calls++; return 'not json'; } });
  run.operations.pushSignals({ signals: [signal('1', '2026-11-26T00:00:00Z')] });
  assert.equal(run.operations.setSchedule('wechat', '08:00'), true);
  assert.equal(await run.operations.runDueRounds(), true);
  assert.equal(run.operations.overview().schedules[0].lastRunDay, null);
  run.clock.value += 6_000;
  assert.equal(await run.operations.runDueRounds(), false, 'the retry is throttled');
  assert.equal(calls, 1);
  run.clock.value += 10 * 60_000;
  assert.equal(await run.operations.runDueRounds(), true);
  assert.equal(calls, 2);
  assert.equal(run.operations.overview().schedules[0].lastRunDay, null);
});

test('a scheduled round whose report is denied backs off instead of calling the agent every tick', async t => {
  let calls = 0;
  let moved = false;
  const run = await setup(t, { runAgent: async (_agent, prompt) => {
    calls++;
    // The project moves to another department while the agent is reading, so the round's report is denied
    // and nothing before the agent call refuses the next attempt.
    if (!moved) {
      moved = true;
      run.storage.db.prepare(`INSERT INTO project_department(owner_id,project_id,department) VALUES ('owner','wechat','engineering')
        ON CONFLICT DO UPDATE SET department=excluded.department`).run();
    }
    return topics(promptRefs(prompt));
  } });
  run.operations.pushSignals({ signals: [signal('1', '2026-11-26T00:00:00Z')] });
  assert.equal(run.operations.setSchedule('wechat', '08:00'), true);
  await run.operations.runDueRounds();
  assert.equal(calls, 1);
  assert.equal(run.operations.overview().schedules[0].lastRunDay, null);
  for (let tick = 0; tick < 5; tick++) {
    run.clock.value += 6_000;
    await run.operations.runDueRounds();
  }
  assert.equal(calls, 1, 'no agent call on every tick after a denied report');
});

test('a malformed saved scheduled result gets a new attempt after durable cooldown', async t => {
  let calls = 0;
  const run = await setup(t, { disk: true, workspaceRegistry: true,
    runAgent: async (_agent, prompt) => ++calls === 1 ? 'not topics' : topics(promptRefs(prompt)) });
  assert.equal(run.command('ActivateCharter', { purpose: 'Read new topics after a restart', reportIntervalMs: 60000 }).verdict, 'allow');
  run.operations.pushSignals({ signals: [signal('retry-1', '2026-11-26T00:00:00Z')] });
  assert.equal(run.operations.setSchedule('wechat', '08:00'), true);
  assert.equal(await run.operations.runDueRounds(), true);
  assert.equal(calls, 1);
  run.storage.close();
  const reopened = await Storage.open(run.storagePath);
  t.after(() => reopened.close());
  const now = () => run.clock.value;
  const registry = new WorkspaceRegistry(reopened.db, 'owner', { dataDirectory: join(run.root, 'data'), now });
  const operations = new Operations(reopened.db, new Governance(reopened, { now }), 'owner', { ...run.config, workspaces: registry });
  const deferred = await operations.catchUpScheduledRound('wechat');
  assert.equal(deferred.reason, 'scheduled_retry_cooldown');
  assert.equal(calls, 1);
  assert.equal(operations.overview().schedules[0].lastRunDay, null);
  run.clock.value += 10 * 60_000;
  assert.equal((await operations.catchUpScheduledRound('wechat')).status, 'recorded');
  assert.equal((await operations.catchUpScheduledRound('wechat')).status, 'duplicate');
  assert.equal(operations.overview().schedules[0].lastRunDay, '2026-11-26');
  const uses = registry.sessions({ taskRef: 'topics:wechat:2026-11-26-auto' }).flatMap(item => item.uses);
  assert.deepEqual(uses.map(use => use.attempt).sort(), [1, 2]);
  assert.ok(uses.every(use => use.receipt?.outputRef && use.receipt?.outcome === 'completed'));
  assert.equal(reopened.db.prepare('SELECT count(*) AS n FROM topic_round_inputs').get().n, 1);
  assert.equal(calls, 2);
});

test('malformed scheduled attempts have a daily cap shared with manual catch-up', async t => {
  let calls = 0;
  const run = await setup(t, { runAgent: async () => { calls++; return 'not topics'; } });
  run.operations.pushSignals({ signals: [signal('retry-1', '2026-11-26T00:00:00Z')] });
  assert.equal(run.operations.setSchedule('wechat', '08:00'), true);
  for (let n = 1; n <= 3; n++) {
    const result = n % 2 ? await run.operations.runDueRounds() : (await run.operations.catchUpScheduledRound('wechat')).status === 'unparsed';
    assert.equal(result, true);
    run.clock.value += 10 * 60_000;
  }
  run.operations.pushSignals({ signals: [signal('new', '2026-11-26T00:01:00Z')] });
  assert.equal((await run.operations.catchUpScheduledRound('wechat')).reason, 'scheduled_attempt_limit');
  assert.equal(calls, 3);
  assert.equal(run.operations.overview().schedules[0].lastRunDay, null);
  assert.equal(run.storage.db.prepare('SELECT count(*) AS n FROM topic_round_inputs').get().n, 0);
});

test('a scheduled input that ages out in the Codex queue is not dispatched', async t => {
  const run = await setup(t, { checkQuota: async () => {} });
  run.config.topicAgent = { kind: 'codex', bin: '/fixture/codex' };
  run.operations.pushSignals({ signals: [signal('exact-edge', '2026-11-25T00:30:00Z')] });
  assert.equal(run.operations.setSchedule('wechat', '08:00'), true);
  const release = await acquireDepartmentQuota('owner', 'codex', run.config.checkQuota);
  const pending = run.operations.catchUpScheduledRound('wechat');
  try {
    await new Promise(setImmediate);
    run.clock.value += 1;
  } finally { release(); }
  const stale = await pending;
  assert.equal(stale.status, 'unavailable');
  assert.equal(stale.reason, 'topic_window_changed');
  assert.equal(run.prompts.length, 0);
  assert.equal(run.storage.db.prepare('SELECT count(*) AS n FROM department_calls').get().n, 0);
  assert.equal((await run.operations.catchUpScheduledRound('wechat')).status, 'empty');
  run.operations.pushSignals({ signals: [signal('fresh-input', '2026-11-26T00:00:00Z')] });
  assert.equal((await run.operations.catchUpScheduledRound('wechat')).status, 'recorded');
  assert.equal(run.prompts.length, 1);
});

test('an administrator can catch up a skipped scheduled day once', async t => {
  const { operations, storage, clock, prompts } = await setup(t);
  operations.pushSignals({ signals: [signal('1', '2026-12-07T23:00:00Z')] });
  assert.equal((await operations.catchUpScheduledRound('wechat')).status, 'denied');
  assert.equal(operations.setSchedule('wechat', '07:30'), true);
  // The day was wrongly marked as already run, as in the production incident.
  storage.db.prepare("UPDATE operations_schedules SET last_run_day='2026-12-08'").run();
  clock.value = at('2026-12-08T00:30:00Z');
  assert.equal(await operations.runDueRounds(), false);
  const round = await operations.catchUpScheduledRound('wechat');
  assert.equal(round.status, 'recorded');
  assert.equal(round.day, '2026-12-08');
  assert.deepEqual(operations.overview().topicRounds.map(item => item.taskRef), ['topics:wechat:2026-12-08-auto']);
  assert.equal(operations.overview().schedules[0].lastRunDay, '2026-12-08');
  assert.equal((await operations.catchUpScheduledRound('wechat')).status, 'duplicate');
  assert.equal(await operations.runDueRounds(), false);
  assert.equal(prompts.length, 1);
});

test('an empty scheduled window leaves the day owed instead of marking it run', async t => {
  const { operations, storage, clock, prompts } = await setup(t);
  operations.pushSignals({ signals: [signal('1', '2026-11-26T00:00:00Z')] });
  assert.equal((await operations.topicRound('wechat')).status, 'recorded');
  assert.equal(operations.setSchedule('wechat', '08:00'), true);
  storage.db.prepare("UPDATE operations_schedules SET last_run_day='2026-11-25'").run();
  clock.value = at('2026-11-26T00:30:00Z');
  assert.equal(await operations.runDueRounds(), true);
  assert.equal(operations.overview().schedules[0].lastRunDay, '2026-11-25', 'an empty window is not the day run');
  // A reading that arrives after the scheduled minute can still fill the day's scheduled round.
  operations.pushSignals({ signals: [signal('2', '2026-11-26T00:29:00Z')] });
  clock.value += 6_000;
  assert.equal(await operations.runDueRounds(), true);
  assert.equal(operations.overview().schedules[0].lastRunDay, '2026-11-26');
  assert.deepEqual(operations.overview().topicRounds.map(round => round.taskRef),
    ['topics:wechat:2026-11-26-auto', 'topics:wechat:2026-11-26']);
  assert.equal(prompts.length, 2);
});

test('an expired-only window reports the backlog without starting an agent', async t => {
  const { operations, prompts, kernel } = await setup(t);
  operations.pushSignals({ signals: [signal('expired', '2026-11-25T00:29:59.999Z')] });
  assert.equal(operations.setSchedule('wechat', '08:00'), true);
  assert.equal(await operations.runDueRounds(), true);
  assert.deepEqual(await operations.topicRound('wechat'), { status: 'empty' });
  assert.equal(prompts.length, 0);
  const [notice] = kernel.departmentReports('owner', 0);
  assert.match(notice.summary, /1 条未用于选题的收录已超出窗口/);
  assert.equal(kernel.departmentReports('owner', 0).length, 1);
  assert.equal(operations.signals('2026-11-25').length, 1);
});

test('the scheduled window and expired-reading notice stay consistent after restart', async t => {
  const run = await setup(t, { disk: true });
  run.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z'), signal('expired', '2026-11-25T00:29:59Z')] });
  assert.equal((await run.operations.topicRound('wechat')).status, 'recorded');
  run.operations.pushSignals({ signals: [signal('3', '2026-11-26T00:10:00Z')] });
  assert.equal(run.operations.setSchedule('wechat', '08:00'), true);
  const agent = run.config.runAgent;
  run.config.runAgent = (...args) => {
    run.operations.pushSignals({ signals: [signal('4', '2026-11-26T00:30:00Z'), signal('5', '2026-11-26T00:29:59.999Z')] });
    return agent(...args);
  };
  assert.equal(await run.operations.runDueRounds(), true);
  run.config.runAgent = agent;
  assert.deepEqual(run.prompts.map(promptRefs), [['s1'], ['s3']]);
  // Simulate a stop after the round committed and before the scheduler marked the local day.
  run.storage.db.exec('UPDATE operations_schedules SET last_run_day=NULL');
  run.storage.close();
  const storage = await Storage.open(run.storagePath);
  t.after(() => storage.close());
  const kernel = new Governance(storage, { now: () => run.clock.value });
  const operations = new Operations(storage.db, kernel, 'owner', run.config);
  assert.equal(await operations.runDueRounds(), true);
  assert.deepEqual(run.prompts.map(promptRefs), [['s1'], ['s3']], 'the committed scheduled round is not rerun');
  assert.equal(operations.overview().schedules[0].lastRunDay, '2026-11-26');
  run.clock.value += 86_400_000;
  assert.equal(await operations.runDueRounds(), true);
  assert.deepEqual(run.prompts.map(promptRefs), [['s1'], ['s3'], ['s4']]);
  assert.equal(kernel.departmentReports('owner', 0).filter(report => report.factKey === 'wechat-reading-window-expired').length, 1);
  assert.deepEqual(operations.unconsumedReadings('wechat').map(item => item.ref), ['s2', 's5']);
});

test('choosing a topic starts one draft and reports the result to the secretary', async t => {
  const { operations, kernel, writes, choose, root } = await setup(t);
  operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z'), signal('2', '2026-11-25T02:00:00Z')] });
  const round = await operations.topicRound('wechat');
  assert.equal(await operations.writeChosenDrafts(), false);
  assert.equal(choose(round.report.reportId, 'topic-2').verdict, 'allow');
  assert.equal(await operations.writeChosenDrafts(), true);
  assert.equal(await operations.writeChosenDrafts(), false);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].directory, join(root, 'drafts', '2026-11-26-topic-2'));
  assert.doesNotMatch(writes[0].prompt, /wechat-news-writer/, 'the writer picks its own skill');
  assert.match(writes[0].prompt, /用写作 skill 写/);
  assert.match(writes[0].prompt, /选题二/);
  assert.match(writes[0].prompt, /x\.com\/a\/status\/2/);
  assert.doesNotMatch(writes[0].prompt, /本轮止于交付文件|\{"title"/, "a first draft is not asked for a JSON reply");
  const result = kernel.departmentReports('owner', 0).at(-1);
  assert.deepEqual([result.kind, result.urgency], ['decision', 'now']);
  assert.match(result.summary, /成稿标题/);
  assert.match(result.summary, /写好了.*准备排版.*不会上传/);
  assert.deepEqual(result.decision.options.map(option => option.id), ['prepare_layout', 'review', 'hold'], 'layout preparation is offered, not upload');
  assert.equal(operations.overview().drafts[0].state, 'written');
});

test('a first draft without a JSON reply takes its title from the article heading', async t => {
  const { operations, storage } = await setup(t, { runWriter: async (_writer, directory) => {
    await writeFile(join(directory, 'final.md'), '> 引言\n\n```bash\n# install deps\n```\n\n# 工单回执不能靠猜\n\n正文。');
    return '写好了，审过一遍也排好了。';
  } });
  const started = operations.startDraftFromLinks({ projectId: 'wechat', note: '写写我们为什么不靠猜工单回执', urls: [] });
  assert.equal(started.status, 'accepted');
  assert.equal(await operations.writeChosenDrafts(), true);
  assert.equal(operations.overview().drafts[0].detail, '工单回执不能靠猜');
  assert.equal(storage.db.prepare("SELECT title FROM tickets WHERE record_id=?").get(started.draftId).title, '工单回执不能靠猜',
    'the ticket opened as 按你交代 takes the article title once it is written');
});

test('a link draft can be pushed without saved source text', async t => {
  const { operations, kernel } = await setup(t, { runWriter: async (_writer, directory) => {
    await writeFile(join(directory, 'final.md'), '# 链接稿\n\n正文。');
    await writeFile(join(directory, 'final.wx.html'), '<p>正文。</p>');
    await rm(join(directory, 'sources'), { recursive: true, force: true });
    return '写好了。';
  } });
  const started = operations.startDraftFromLinks({ projectId: 'wechat', note: '写这条', urls: ['https://x.com/a/status/901'] });
  assert.equal(started.status, 'accepted', started.reason);
  assert.equal(await operations.writeChosenDrafts(), true);
  const report = kernel.departmentReports('owner', 0).at(-1);
  assert.deepEqual(report.decision.options.map(option => option.id), ['publish', 'review', 'hold'], report.summary);
});

test('a written draft asks the Owner before it is pushed to the draft box on the project publish host', async t => {
  const published = [];
  let outcome = { mediaId: 'media-1', images: 3 };
  const { operations, kernel, choose, storage, clock } = await setup(t, {
    runWriter: async (_writer, directory) => {
      await writeFile(join(directory, 'final.md'), '# 稿件');
      await writeFile(join(directory, 'final.wx.html'), '<p>稿件</p>');
      return '{"title":"成稿标题"}';
    },
    runPublish: async (host, directory, article, id) => {
      published.push({ host, directory, article, id });
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  });
  const write = async optionId => {
    operations.pushSignals({ signals: [signal(optionId, new Date(clock.value).toISOString())] });
    const round = await operations.topicRound('wechat');
    assert.equal(choose(round.report.reportId, optionId).verdict, 'allow');
    assert.equal(await operations.writeChosenDrafts(), true);
    return kernel.departmentReports('owner', 0).at(-1);
  };

  const latest = () => kernel.departmentReports('owner', 0).at(-1);
  const publication = draft => operations.overview().publications.find(item => item.draftId === draft);
  const first = await write('topic-1');
  const firstDraft = operations.overview().drafts[0].directiveId;
  assert.deepEqual([first.kind, first.decision.recommendedOptionId], ['decision', 'hold']);
  assert.deepEqual(first.decision.options.map(option => option.id), ['publish', 'review', 'hold']);
  assert.match(first.summary, /写好了.*先看稿.*确认推到草稿箱/);
  assert.equal(first.decision.options[0].cost, '先在设置里绑定发布主机和公众号 AppID');
  assert.equal(await operations.publishApproved(), false, 'nothing runs before the Owner answers');
  assert.equal(choose(first.reportId, 'publish').verdict, 'allow');
  assert.equal(await operations.publishApproved(), true);
  assert.equal(published.length, 0);
  const noHost = latest();
  assert.deepEqual([noHost.kind, noHost.decision.options.map(option => option.label)], ['decision', ['重新推送', '先不发']]);
  assert.match(noHost.summary, /第 1 次.*还没给这个项目选公众号发布主机.*要重新推送吗/);
  assert.deepEqual([publication(firstDraft).state, publication(firstDraft).reportId], ['waiting', noHost.reportId],
    'a failure asks again instead of stranding the draft');
  assert.equal(await operations.publishApproved(), false, 'the retry waits for the Owner too');

  assert.equal(operations.setPublishHost('wechat','aliyun',fixturePublishAccount), 'host_not_found');
  storage.db.prepare("INSERT INTO hosts(owner_id,alias,label,note,added_at) VALUES ('owner','aliyun','阿里云','',1)").run();
  assert.equal(operations.setPublishHost('missing', 'aliyun'), 'project_not_found');
  assert.equal(operations.setPublishHost('wechat','aliyun',fixturePublishAccount), 'ok');
  assert.deepEqual(operations.overview().publishHosts.map(row => ({ ...row })), [{ projectId: 'wechat', host: 'aliyun', accountId:fixturePublishAccount }]);

  assert.equal(choose(noHost.reportId, 'publish').verdict, 'allow');
  assert.equal(await operations.publishApproved(), true);
  assert.equal(published.length, 0, 'a newly selected destination requires a fresh approval');
  assert.equal(choose(latest().reportId, 'publish').verdict, 'allow');
  assert.equal(await operations.publishApproved(), true);
  assert.equal(await operations.publishApproved(), false);
  assert.equal(published.length, 1);
  assert.deepEqual([published[0].host, published[0].article.title], ['aliyun', '成稿标题']);
  assert.match(published[0].directory, /drafts\/2026-11-26-topic-1$/);
  assert.match(published[0].id, /^[A-Za-z0-9-]+$/);
  assert.deepEqual([latest().kind, /已推到公众号草稿箱（经 阿里云，上传 3 张图片）/.test(latest().summary)], ['result', true]);
  assert.deepEqual([publication(firstDraft).state, publication(firstDraft).mediaId], ['published', 'media-1']);

  const second = await write('topic-2');
  assert.equal(second.decision.options[0].cost, '经 阿里云 上传到 ' + fixturePublishAccount);
  assert.equal(choose(second.reportId, 'hold').verdict, 'allow');
  assert.equal(await operations.publishApproved(), true);
  assert.equal(published.length, 1, 'holding never uploads');
  assert.equal(operations.overview().publications[0].state, 'held');

  outcome = new Error('公众号接口 draft/add 返回 40007：invalid media_id');
  const third = await write('topic-3');
  const thirdDraft = operations.overview().drafts.find(item => item.optionId === 'topic-3').directiveId;
  assert.equal(choose(third.reportId, 'publish').verdict, 'allow');
  assert.equal(await operations.publishApproved(), true);
  assert.match(latest().summary, /第 1 次.*40007/);
  assert.equal(choose(latest().reportId, 'publish').verdict, 'allow');
  assert.equal(await operations.publishApproved(), true);
  assert.match(latest().summary, /第 2 次.*40007/, 'the same failure twice is still a new question');
  assert.deepEqual([publication(thirdDraft).state, publication(thirdDraft).host, publication(thirdDraft).reportId],
    ['waiting', 'aliyun', latest().reportId]);

  storage.db.prepare("UPDATE operations_publications SET state='publishing' WHERE draft_id=?").run(thirdDraft);
  new Operations(storage.db, kernel, 'owner', { now: () => clock.value });
  assert.equal(publication(thirdDraft).phase, 'upload_outcome_unknown', 'an interrupted publish remains unresolved');
  assert.equal(latest().kind, 'blocked');
  assert.match(latest().summary, /未收到公众号草稿箱回执/);
  assert.equal(await operations.publishApproved(), false);
  assert.equal(published.length, 3);
});

test('a missing final.md blocks, while a missing writer waits before any invocation starts', async t => {
  const silent = await setup(t, { runWriter: async () => '{"title":"x"}' });
  silent.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
  silent.choose((await silent.operations.topicRound('wechat')).report.reportId, 'topic-1');
  assert.equal(await silent.operations.writeChosenDrafts(), true);
  const blocked = silent.kernel.departmentReports('owner', 0).at(-1);
  assert.equal(blocked.kind, 'blocked');
  assert.match(blocked.summary, /final\.md/);
  assert.equal(silent.operations.overview().drafts[0].state, 'failed');

  const unconfigured = await setup(t, { writer: null });
  unconfigured.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
  unconfigured.choose((await unconfigured.operations.topicRound('wechat')).report.reportId, 'topic-1');
  assert.equal(await unconfigured.operations.writeChosenDrafts(), true);
  assert.match(unconfigured.kernel.departmentReports('owner', 0).at(-1).summary, /找不到.*写稿 agent/);
  assert.equal(unconfigured.operations.overview().jobs[0].state, 'waiting');
});

test('a waiting draft is reported once per cause and is shown as queued, not failed', async t => {
  const run = await setup(t, { writer: null });
  run.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
  run.choose((await run.operations.topicRound('wechat')).report.reportId, 'topic-1');
  assert.equal(await run.operations.writeChosenDrafts(), true);
  const reports = () => run.kernel.departmentReports('owner', 0).filter(report => /等待恢复/.test(report.summary)).length;
  assert.equal(reports(), 1);
  assert.deepEqual([run.operations.overview().drafts[0].state, run.operations.overview().drafts[0].detail], ['queued', null]);
  for (let i = 0; i < 3; i++) {
    run.clock.value = run.operations.overview().jobs[0].retryAt;
    assert.equal(await run.operations.writeChosenDrafts(), true);
  }
  assert.equal(reports(), 1, 'rechecking the same wait stays silent');
  assert.equal(run.operations.overview().jobs[0].state, 'waiting');
  run.clock.value = run.operations.overview().jobs[0].retryAt;
  run.config.checkQuota = async () => { throw new DepartmentUnavailable('provider_quota', run.clock.value + 60_000); };
  run.config.writer = { kind: 'claude', bin: '/fixture/claude' };
  assert.equal(await run.operations.writeChosenDrafts(), true);
  assert.equal(reports(), 2, 'a different cause is reported');
});

test('legacy drafts that already have an upload decision keep the Owner choice; only undecided ones are reviewed', async t => {
  const run = await setup(t);
  const insertDraft = (id, detail) => run.storage.db.prepare(`INSERT INTO operations_drafts VALUES
    ('owner','wechat',?,'legacy-report','topic-1','written',?,?,?,?)`).run(id, join(run.root, id), run.clock.value, run.clock.value, detail);
  insertDraft('held-draft', '已暂缓的稿件');
  run.storage.db.prepare(`INSERT INTO operations_publications(owner_id,draft_id,project_id,report_id,state,host,media_id,created_at,finished_at,detail,attempts)
    VALUES ('owner','held-draft','wechat','legacy-decision','held',NULL,NULL,?,?,NULL,0)`)
    .run(run.clock.value, run.clock.value);
  assert.equal(await run.operations.writeChosenDrafts(), false);
  assert.deepEqual(run.operations.overview().jobs, []);
  assert.equal(run.reviews.length, 0);

  insertDraft('undecided-draft', '没有上传决定的稿件');
  await run.operations.writeChosenDrafts();
  assert.deepEqual(run.operations.overview().jobs.map(job => job.draftId), ['undecided-draft']);
});

test('a written draft whose layout references a missing image stays written and says why it cannot be pushed', async t => {
  const broken = await setup(t, { runWriter: async (_writer, directory) => {
    await writeFile(join(directory, 'final.md'), '# 稿件');
    await writeFile(join(directory, 'final.wx.html'), '<img src="shots/none.png">');
    return '{"title":"缺图稿件"}';
  } });
  broken.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
  broken.choose((await broken.operations.topicRound('wechat')).report.reportId, 'topic-1');
  assert.equal(await broken.operations.writeChosenDrafts(), true);
  const report = broken.kernel.departmentReports('owner', 0).at(-1);
  assert.equal(report.kind, 'decision');
  assert.deepEqual(report.decision.options.map(option => option.id), ['review', 'hold']);
  assert.match(report.summary, /写好了.*还不能推草稿箱：稿件引用的图片不存在/);
  assert.equal(broken.storage.db.prepare('SELECT count(*) AS n FROM draft_approvals').get().n, 0);
  assert.equal(broken.operations.overview().drafts[0].state, 'written');
});

test('collectors push through the control API, and topics come back over it', async t => {
  const { operations, kernel } = await setup(t);
  const server = controlServer(kernel, { ownerId: 'owner', token: 'loopback-operations', operations });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/v1';
  const headers = { Authorization: 'Bearer loopback-operations', 'Content-Type': 'application/json' };
  const post = (path, value) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(value) });
  assert.equal((await fetch(base + '/reading-signals', { method: 'POST', body: '{}' })).status, 401);
  assert.deepEqual(await (await post('/reading-signals', { signals: [signal('1', '2026-11-25T01:00:00Z')] })).json(), { received: 1, updated: 0 });
  assert.equal((await post('/reading-signals', { signals: [{ source: 'x' }] })).status, 400);
  const day = await (await fetch(base + '/reading-signals?day=2026-11-25', { headers })).json();
  assert.deepEqual([day.timeZone, day.signals.length], ['Asia/Shanghai', 1]);
  assert.equal((await post('/operations/schedule', { projectId: 'wechat', time: '25:00' })).status, 400);
  assert.equal((await (await post('/operations/schedule', { projectId: 'wechat', time: '07:30' })).json()).schedules[0].minute, 450);
  const dated = await post('/operations/wechat-topics', { projectId: 'wechat', day: '2026-11-25' });
  assert.equal(dated.status, 400);
  assert.equal((await dated.json()).error, 'topic_date_not_supported');
  const round = await post('/operations/wechat-topics', { projectId: 'wechat' });
  assert.equal(round.status, 200);
  assert.equal((await round.json()).status, 'recorded');
  assert.equal((await post('/operations/wechat-topics', { projectId: 'wechat' })).status, 404);
  // A manual catch-up runs the day's scheduled batch and does not let a later timer duplicate it.
  await post('/reading-signals', { signals: [signal('2', '2026-11-26T00:29:00Z')] });
  const caughtUp = await post('/operations/wechat-topics/catch-up', { projectId: 'wechat' });
  assert.equal(caughtUp.status, 200);
  assert.equal((await caughtUp.json()).status, 'recorded');
  const repeated = await post('/operations/wechat-topics/catch-up', { projectId: 'wechat' });
  assert.equal(repeated.status, 200);
  assert.equal((await repeated.json()).status, 'duplicate');

  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const bare = controlServer(new Governance(storage), { ownerId: 'owner', token: 'loopback-operations' });
  bare.listen(0, '127.0.0.1');
  await once(bare, 'listening');
  t.after(() => bare.close());
  const response = await fetch('http://127.0.0.1:' + bare.address().port + '/v1/operations', { headers });
  assert.deepEqual([response.status, (await response.json()).error], [404, 'operations_unavailable']);
});

test('KnowLeaf records convert into reading signals, and agent output parsing is strict', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perpetua-knowleaf-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'inbox.sqlite');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE entries(key TEXT PRIMARY KEY,title TEXT,summary TEXT,category TEXT);
    CREATE TABLE signals(fact TEXT PRIMARY KEY,key TEXT,body TEXT,confirmed TEXT);`);
  const add = db.prepare('INSERT INTO signals VALUES (?,?,?,NULL)');
  add.run('x:1', 'x:1', JSON.stringify({ source: 'x', action: 'repost', url: 'https://x.com/a/status/1', captured: '2026-11-25T07:10:00Z' }));
  add.run('w:2', 'w:2', JSON.stringify({ source: 'wechat', action: 'favorite', url: 'https://mp.weixin.qq.com/s/abc',
    captured: '2026-11-24T07:10:00Z', action_at: '2026-11-23T07:10:00Z' }));
  add.run('bad', 'bad', 'not json');
  db.prepare("INSERT INTO entries VALUES ('x:1','标题','摘要','ai')").run();
  db.close();
  assert.deepEqual(knowLeafSignals(path), [
    { source: 'x', externalId: 'x:1', action: 'repost', url: 'https://x.com/a/status/1', occurredAt: at('2026-11-25T07:10:00Z'), title: '标题', text: '摘要' },
    { source: 'wechat', externalId: 'w:2', action: 'favorite', url: 'https://mp.weixin.qq.com/s/abc', occurredAt: at('2026-11-23T07:10:00Z') },
  ]);
  const items = [{ ref: 's1' }, { ref: 's2' }];
  assert.equal(parseTopics(JSON.stringify({ topics: [{ title: 'a', angle: 'b', basis: ['x'] }, { title: 'c', angle: 'd', basis: ['s1'] }] }), items), undefined);
  assert.equal(parseTopics('无', items), undefined);
  assert.equal(agentText('claude', JSON.stringify({ is_error: false, result: 'ok' })), 'ok');
  assert.equal(agentText('claude', JSON.stringify({ is_error: true, result: 'ok' })), undefined);
  assert.equal(agentText('codex', ['{"type":"item.completed","item":{"type":"agent_message","text":"a"}}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"b"}}'].join('\n')), 'b');
});

test('a selected draft resumes across a disk restart and daily limits without repeating its writer', async t => {
  const {operations, choose, writes, reviews, kernel, storage, storagePath, config, clock} = await setup(t, { disk: true });
  setCallLimit(storage.db, 'owner', 'operations', 1);
  operations.pushSignals({signals:[signal('1','2026-11-25T01:00:00Z')]});
  const round = await operations.topicRound('wechat');
  choose(round.report.reportId,'topic-1');
  await operations.writeChosenDrafts();
  assert.equal(writes.length,0);
  const waiting = operations.overview().jobs[0];
  assert.deepEqual([waiting.stage,waiting.state,waiting.reason], ['write','waiting','daily_call_limit']);
  assert.equal(waiting.retryAt, at('2026-11-26T16:00:00Z'));
  assert.equal(kernel.portfolioBudget('owner').committedUnits,0,'agent calls do not use the governed task budget');
  assert.deepEqual(callLimits(storage.db,'owner',clock.value).find(item => item.department === 'operations'),
    {department:'operations',dailyLimit:1,usedToday:1});
  storage.close();
  const reopened = await Storage.open(storagePath); t.after(() => reopened.close());
  const restored = new Operations(reopened.db, new Governance(reopened,{now:()=>clock.value}), 'owner', config);
  assert.equal(await restored.writeChosenDrafts(),false);
  clock.value = waiting.retryAt;
  assert.equal(await restored.writeChosenDrafts(),true);
  assert.equal(writes.length,1);
  assert.equal(reviews.length,0);
  const reviewWait = restored.overview().jobs[0];
  assert.deepEqual([reviewWait.draftId,reviewWait.stage,reviewWait.state],[waiting.draftId,'review','complete']);
  assert.equal(reviewWait.reason,'owner_draft_ready');
  assert.equal(writes.length,1,'the final handoff does not repeat the writer');
  assert.equal(reviews.length,0,'a restart is not an independent review request');
  assert.equal(restored.overview().jobs[0].state,'complete');
  assert.equal(await restored.writeChosenDrafts(),false);
});

test('changed draft needs fresh approval and publication evidence feeds later topics', async t => {
  const uploads = [];
  const {operations, choose, storage, kernel, clock, prompts} = await setup(t, {
    runWriter:async (_,dir) => {
      await writeFile(join(dir,'final.md'),'content');
      await writeFile(join(dir,'final.wx.html'),'<p>approved</p>');
      return '{"title":"article"}';
    }, runPublish:async (...args) => {uploads.push(args);return {mediaId:'box-id',images:0};}
  });
  storage.db.prepare("INSERT INTO hosts(owner_id,alias,label,note,added_at) VALUES ('owner','test','test','',1)").run();
  operations.setPublishHost('wechat','test',fixturePublishAccount);
  operations.pushSignals({signals:[signal('1','2026-11-25T01:00:00Z')]});
  const round = await operations.topicRound('wechat');
  choose(round.report.reportId,'topic-1');
  await operations.writeChosenDrafts();
  const draft = operations.overview().drafts[0];
  const latest = () => kernel.departmentReports('owner',0).at(-1);
  choose(latest().reportId,'publish');
  await writeFile(join(draft.directory,'final.wx.html'),'<p>revised</p>');
  await operations.publishApproved();
  assert.equal(uploads.length,0);
  // The approval named the old version: the Owner is asked again about the new one, without a second review.
  assert.equal(await operations.writeChosenDrafts(),true,'re-offer changed files locally');
  assert.equal(operations.overview().publications[0].phase,'awaiting_upload_approval');
  assert.match(latest().summary,/写好了.*确认推到草稿箱/);
  assert.equal(await operations.writeChosenDrafts(),false);
  assert.equal(storage.db.prepare('SELECT count(*) n FROM content_reviews').get().n,0);
  assert.equal(choose(latest().reportId,'publish').verdict,'allow');
  storage.db.exec(`CREATE TRIGGER fail_upload_report BEFORE INSERT ON department_reports
    WHEN json_extract(NEW.body,'$.kind')='result' BEGIN SELECT RAISE(ABORT,'report unavailable'); END`);
  assert.ok(await operations.publishApproved());
  assert.equal(operations.overview().publications[0].state,'published');
  storage.db.exec('DROP TRIGGER fail_upload_report');
  clock.value += 60_000;
  assert.ok(await operations.publishApproved());
  assert.equal(await operations.publishApproved(),false);
  assert.equal(uploads.length,1);
  const subject = {projectId:'wechat',accountId:fixturePublishAccount,articleId:'123_1',draftId:draft.directiveId};
  assert.equal(operations.followup.link({...subject,publishedAt:clock.value,cohort:'weekly',windowPolicy:'elapsed',
    evidence:manualEvidence(subject,clock.value,'box-id')}),true);
  const end = clock.value + 6*3600000;
  const sample = {...subject,hours:6,windowEnd:end,readUsers:0,evidence:'controlled-receipt'};
  assert.equal(operations.followup.record(sample),false);
  clock.value = end;
  await operations.followup.due();
  assert.equal(operations.followup.reviews().find(x=>x.hours===6).state,'missing');
  assert.equal(operations.followup.record(sample),true);
  assert.equal(operations.followup.record({...sample,articleId:'456_1'}),false);
  assert.equal(operations.followup.record(sample),true);
  operations.pushSignals({signals:[signal('2',new Date(clock.value).toISOString())]});
  await operations.topicRound('wechat');
  assert.match(prompts.at(-1),/"articleId":"123_1"/);
  assert.match(prompts.at(-1),/"reads":0/);
});

test('reviews compare only older known readings for the same account, cohort and window',async t => {
  const {storage, operations,clock} = await setup(t);
  for (const [index,reads,cohort] of [[1,20,'news'],[2,40,'news'],[3,999,'other'],[4,0,'news']]) {
    const draft = 'draft-' + index;
    const published = clock.value - (8-index)*86400000;
    storage.db.prepare('INSERT INTO article_links VALUES (?,?,?,?,?,?,?,?)').run('owner','wechat',draft,'revision-'+index,'account',index+'_1',published,cohort);
    storage.db.prepare("INSERT INTO article_windows VALUES (?,?,6,?,'observed',?,'receipt',?,NULL)").run('owner',draft,published+6*3600000,reads,clock.value);
  }
  const review = operations.followup.reviews('wechat')[0];
  assert.equal(review.baseline,'30');
  assert.deepEqual(review.peers,['2_1','1_1']);
  assert.match(review.conclusion,/原因未知/);
  assert.match(review.suggestion,/仅调整标题角度/);
});

test('a partial writer directory survives recovery and an explicit retry uses a fresh directory', async t => {
  const { operations, storage, kernel, clock, choose, writes } = await setup(t);
  operations.pushSignals({signals:[signal('1','2026-11-25T01:00:00Z')]});
  const round = await operations.topicRound('wechat'); choose(round.report.reportId,'topic-1');
  await operations.writeChosenDrafts();
  const draft = operations.overview().drafts[0];
  storage.db.prepare("UPDATE operations_drafts SET state='writing',finished_at=NULL").run();
  const resumed = new Operations(storage.db,kernel,'owner',{now:()=>clock.value});
  assert.equal(resumed.overview().drafts[0].state,'failed');
  assert.equal(await operations.writeChosenDrafts(),false);
  assert.equal(resumed.retryDraft(draft.directiveId),true);
  assert.equal(await operations.writeChosenDrafts(),true);
  assert.notEqual(writes[0].directory,writes[1].directory);
});

test('blocked writes require an explicit atomic retry, retaining the previous directory and its audit report', async t => {
  for (const failure of ['writer_result_unknown','missing_final']) {
    const attempts = [];
    const run = await setup(t, {runWriter:async (_agent,directory) => {
      attempts.push(directory);
      if (attempts.length === 1) {
        await writeFile(join(directory,'partial.md'),'retain the first attempt');
        if (failure === 'writer_result_unknown') throw new Error('writer transport closed after starting');
      } else await writeFile(join(directory,'final.md'),'a new explicitly requested draft');
      return '{"title":"重试稿件"}';
    }});
    const {operations,storage,kernel,clock,choose} = run;
    operations.pushSignals({signals:[signal('1','2026-11-25T01:00:00Z')]});
    choose((await operations.topicRound('wechat')).report.reportId,'topic-1');
    await operations.writeChosenDrafts();
    const before = operations.overview();
    const draft = before.drafts[0];
    assert.equal(draft.detail,failure);
    assert.equal(before.jobs[0].state,'blocked');
    clock.value += 3*86400000;
    assert.equal(await operations.writeChosenDrafts(),false);
    assert.equal(attempts.length,1);
    const reportsBefore = kernel.departmentReports('owner',0);
    storage.db.exec(`CREATE TRIGGER fail_explicit_draft_retry BEFORE UPDATE ON operations_draft_jobs
      WHEN NEW.reason='explicit_write_retry' BEGIN SELECT RAISE(ABORT,'retry unavailable'); END`);
    assert.throws(() => operations.retryDraft(draft.directiveId),/retry unavailable/);
    assert.deepEqual(operations.overview().drafts,before.drafts);
    assert.deepEqual(operations.overview().jobs,before.jobs);
    assert.deepEqual(kernel.departmentReports('owner',0),reportsBefore);
    storage.db.exec('DROP TRIGGER fail_explicit_draft_retry');
    assert.equal(operations.retryDraft(draft.directiveId),true);
    assert.equal(operations.retryDraft(draft.directiveId),false,'a repeated request cannot restart a pending attempt');
    const pending = operations.overview();
    assert.equal(pending.jobs[0].state,'pending');
    assert.notEqual(pending.drafts[0].directory,draft.directory);
    assert.equal(attempts.length,1,'the explicit request schedules a new attempt without invoking the writer inline');
    assert.ok(kernel.departmentReports('owner',0).some(report => report.summary.includes(draft.directory)
      && report.summary.includes(failure) && report.evidenceRefs.includes(draft.directiveId)));
    assert.equal(await operations.writeChosenDrafts(),true);
    assert.equal(attempts.length,2);
    assert.equal(operations.overview().jobs[0].state,'complete');
    assert.equal(await readFile(join(draft.directory,'partial.md'),'utf8'),'retain the first attempt');
    assert.notEqual(attempts[0],attempts[1]);
  }
});

test('an explicit retry keeps the same ticket after a known unverified writer exit', async t => {
  for (const complete of [false,true]) await t.test(complete ? 'retained package' : 'no package', async t => {
    let writers = 0, terminal = false, originalDirectory;
    const starts = [];
    const checkpoint = {afterSeq:7,promptDigest:'a'.repeat(64)};
    const run = await setup(t,{workspaceRegistry:true,writer:{kind:'dsh',bin:'/fixture/dsh'},
      observeDshTurn:async (native,saved)=>{
        assert.equal(native,'stopped-writer-retry'); assert.deepEqual(saved,checkpoint);
        return terminal ? {state:'idle'} : undefined;
      },
      runWriter:async (agent,dir,prompt,_signal,_record,turn)=>{
        writers++;
        starts.push(turn.sessionId);
        if (writers === 2) {
          const fromProject=dir.slice(turn.cwd.length+1);
          assert.match(fromProject,/^drafts\/[^/]+-retry-1$/);
          assert.ok(prompt.startsWith('从当前工作目录读取和保存本篇文件，使用相对路径：'+fromProject+'\n'));
          assert.ok(!prompt.includes(originalDirectory),'second attempt must not instruct the writer to use old folder');
          nativeReceipt(agent,turn,turn.sessionId ?? 'stopped-writer-fresh');
          // Replay the real Desktop failure: an old conversation remembers the old article folder.
          await writeFile(join(turn.sessionId ? originalDirectory : dir,'final.md'),'# Retried article');
          return '{"title":"Retried article"}';
        }
        originalDirectory = dir;
        nativeReceipt(agent,turn,'stopped-writer-retry');
        turn.onDshTurn(checkpoint);
        await writeFile(join(dir,'partial.md'),'previous evidence');
        throw new Error('DSH Desktop turn did not finish; its outcome needs checking');
      },
    });
    assert.equal(run.command('ActivateCharter',{purpose:'Retry this exact draft',reportIntervalMs:60000}).verdict,'allow');
    assert.equal(run.command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}}).verdict,'allow');
    const {draftId}=run.operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.com/source']});
    await run.operations.writeChosenDrafts();
    const before=run.operations.draftLifecycle(draftId);
    const dir=before.draft.directory;
    const db=run.storage.db;
    assert.equal(before.stoppedWriteUpdatedAt,undefined,'an unknown exact turn does not expose retry');
    terminal = true;
    assert.equal(await run.operations.checkUnknownDrafts(),true);
    assert.equal(run.operations.draftLifecycle(draftId).job.reason,'writer_ended_without_verified_package');
    assert.equal(db.prepare("SELECT exit_confirmed FROM operations_draft_assignments WHERE draft_id=?").get(draftId).exit_confirmed,1);
    if(complete) {
      await writeFile(join(dir,'final.md'),'# Recovered original article');
      await writeFile(join(dir,'final.wx.html'),'<h1>Recovered original article</h1>');
    }
    assert.equal(await run.operations.writeChosenDrafts(),false,'no automatic rewrite');
    const token = 'fixture-stopped-writing';
    const server = controlServer(run.kernel,{ownerId:'owner',token,operations:run.operations});
    server.listen(0,'127.0.0.1'); await once(server,'listening');
    t.after(()=>new Promise(resolve=>server.close(resolve)));
    const base='http://127.0.0.1:'+server.address().port+'/v1/operations';
    const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
    const details=await fetch(base+'/drafts/'+draftId+'/lifecycle',{headers});
    assert.equal(details.status,200);
    const shown=await details.json();
    assert.equal(shown.stoppedWriteUpdatedAt, shown.job.updatedAt);
    assert.deepEqual(shown.source, { title:'按你发的这条链接写一篇', urls:['https://example.com/source'] });
    const click=version=>fetch(base+'/retry-draft',{method:'POST',headers,body:JSON.stringify({draftId,expectedStoppedWriteUpdatedAt:version})});
    assert.equal((await click(shown.stoppedWriteUpdatedAt+1)).status,409,'stale page cannot queue writing');
    const retry=await click(shown.stoppedWriteUpdatedAt);
    assert.equal(retry.status,200);
    assert.deepEqual(await retry.json(),{ok:true,stage:complete?'review':'write'});
    assert.equal((await run.operations.retryDraftAfterCheck(draftId)).ok,false,'generic rechecks do not requeue');
    assert.equal((await click(shown.stoppedWriteUpdatedAt)).status,409,'the old detail does not queue a second attempt');
    const after=run.operations.draftLifecycle(draftId);
    assert.equal(after.stoppedWriteUpdatedAt,undefined);
    assert.equal(after.job.state,'pending');
    assert.equal(after.draft.directory===dir,complete,'only a fresh writing attempt gets a new directory');
    assert.equal(await readFile(join(dir,'partial.md'),'utf8'),'previous evidence');
    assert.equal(run.operations.overview().drafts.length,1);
    assert.equal(writers,1,'retry schedules, it does not invoke the writer inline');
    assert.equal(run.operations.overview().publications.length,0);
    if (!complete) {
      assert.equal(await run.operations.writeChosenDrafts(),true);
      assert.deepEqual(starts,[null,null],'a fresh folder must not resume the old DSH conversation');
      assert.equal(run.operations.draftLifecycle(draftId).draft.status,'in_review');
      assert.equal(await readFile(join(after.draft.directory,'final.md'),'utf8'),'# Retried article');
      await assert.rejects(readFile(join(dir,'final.md')),{code:'ENOENT'});
      assert.equal(await run.operations.writeChosenDrafts(),false);
      assert.equal(run.operations.draftLifecycle(draftId).review,null,'handoff waits for the owner to request review');
    }
  });
});

test('a delayed daily reading is retried only for an aligned window', async t => {
  const {operations,storage,clock} = await setup(t);
  storage.db.prepare("UPDATE projects SET state='active' WHERE id='wechat'").run();
  storage.db.prepare("INSERT INTO wechat_article_read_grants VALUES ('owner','wechat','demo',1,NULL)").run();
  const hour = 3600000;
  const published = at('2026-11-24T16:00:00Z');
  storage.db.prepare("INSERT INTO article_links VALUES ('owner','wechat','draft','digest','demo','123_1',?,'weekly')").run(published);
  for (const h of [6,24]) storage.db.prepare("INSERT INTO article_windows VALUES ('owner','draft',?,?,'pending',NULL,NULL,NULL,NULL)")
    .run(h,published + h*hour);
  clock.value = published + 24*hour;
  let calls = 0;
  const reader = { accountId:'demo',read:async () => ++calls===1 ? {status:'unavailable',reason:'wechat_reader_busy'} :
    {status:'observed',sourceDigest:'a'.repeat(64),snapshot:{endpoint:'datacube/getarticletotaldetail',freshness:'current',
      articles:[{articleId:'123_1',title:'测试文章',publicUrl:null,days:[{on:'2026-11-25',readUsers:0}]}]}} };
  await operations.followup.due(reader);
  assert.equal(calls,0);
  await operations.followup.due(reader);
  assert.equal(calls,1);
  assert.equal(await operations.followup.due(reader),false);
  clock.value += hour;
  assert.equal(await operations.followup.due(reader),true);
  assert.equal(operations.followup.reviews()[0].reads,0);
  assert.equal(calls,2);
});

test('only a typed preflight refusal can resume automatically; a started writer with an unknown outcome never replays', async t => {
  let unavailable = false;
  const ready = await setup(t, { checkQuota: async kind => {
    if (unavailable && kind === 'claude') throw new DepartmentUnavailable('provider_temporarily_unavailable', ready.clock.value + 120_000);
  } });
  ready.operations.pushSignals({signals:[signal('1','2026-11-25T01:00:00Z')]});
  ready.choose((await ready.operations.topicRound('wechat')).report.reportId,'topic-1');
  unavailable = true;
  await ready.operations.writeChosenDrafts();
  const waiting = ready.operations.overview().jobs[0];
  assert.equal(waiting.state,'waiting');
  assert.equal(ready.writes.length,0);
  assert.equal(await ready.operations.writeChosenDrafts(),false);
  unavailable = false; ready.clock.value = waiting.retryAt;
  await ready.operations.writeChosenDrafts();
  assert.equal(ready.writes.length,1);
  assert.equal(ready.operations.overview().jobs[0].state,'complete');

  let started = 0;
  const uncertain = await setup(t, {runWriter:async (_agent, directory) => {
    started++;
    await writeFile(join(directory,'partial.md'),'preserve this partial result');
    throw new DepartmentUnavailable('provider_temporarily_unavailable',at('2026-11-27T00:00:00Z'));
  }});
  uncertain.operations.pushSignals({signals:[signal('1','2026-11-25T01:00:00Z')]});
  uncertain.choose((await uncertain.operations.topicRound('wechat')).report.reportId,'topic-1');
  await uncertain.operations.writeChosenDrafts();
  assert.equal(uncertain.operations.overview().jobs[0].state,'blocked');
  uncertain.clock.value += 3*86400000;
  assert.equal(await uncertain.operations.writeChosenDrafts(),false);
  assert.equal(started,1);
  assert.equal(await readFile(join(uncertain.operations.overview().drafts[0].directory,'partial.md'),'utf8'),'preserve this partial result');
});

test('writer and reviewer both load their selected skills; reviewer gets an inline evidence package', async t => {
  const reviewPrompts = [];
  const run = await setupWithOwnerReview(t, { runReviewer: async (_agent, prompt) => { reviewPrompts.push(prompt); return reviewResult(reviewPackage(prompt)); } });
  const pinned = { 'operations.writer': 'tech-essay-writer', 'operations.reviewer': 'wechat-editorial-review' };
  run.config.skillFor = step => pinned[step];
  run.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
  run.choose((await run.operations.topicRound('wechat')).report.reportId, 'topic-1');
  await run.operations.writeChosenDrafts();
  assert.match(run.writes[0].prompt, /用 tech-essay-writer skill 写，写完用 wechat-editorial-review skill 审一遍/);
  assert.match(reviewPrompts[0], /先加载 wechat-editorial-review skill/);
  assert.match(reviewPrompts[0], /需要时可以看原帖、原文和评论区/);
  const materials = reviewPackage(reviewPrompts[0]);
  assert.equal(materials.markdown.path, 'final.md');
  assert.match(materials.markdown.text,/\S/);
  assert.equal(Object.hasOwn(materials.markdown, 'absolutePath'),false);
  assert.ok(materials.sources.some(source => source.hasText));
  assert.equal(Object.hasOwn(materials, 'html'), false);
  assert.doesNotMatch(reviewPrompts[0], /final\.wx\.html|uploadDigest/);
  run.config.skillFor = () => undefined;
  run.operations.pushSignals({ signals: [signal('2', '2026-11-26T00:20:00Z')] });
  run.choose((await run.operations.topicRound('wechat')).report.reportId, 'topic-1');
  await run.operations.writeChosenDrafts();
  assert.match(run.writes[1].prompt, /用写作 skill 写，写完用审稿 skill 审一遍/);
  assert.match(reviewPrompts[1], /先加载 wechat-editorial-review skill/);
  assert.doesNotMatch(reviewPrompts[1], /没有读文件、图片、联网/);
});

test('a review receipt must report completion for the exact review and frozen version to offer upload', async t => {
  const failure = '这次审稿没有完成，原因是没有权限读取冻结的稿件和来源。无法得出事实核对结论，也没有进行结构与表达方面的审阅。因此本轮没有独立审稿报告，请不要上传，不要把这段话当作审稿意见。';
  for (const [name, reply, reason] of [
    ['long Chinese failure', () => failure, 'invalid_review_evidence'],
    ['wrong package digest', f => reviewResult(f,'短评。',{packageDigest:'0'.repeat(64)}),'invalid_review_evidence'],
    ['another review of the same draft', f => reviewResult(f,'短评。',{reviewId:'review-from-earlier-run'}),'invalid_review_evidence'],
    ['stored v2 shape passed as native output', f => JSON.stringify({version:2,packageDigest:f.packageDigest,report:'这是历史报告。'}),'invalid_review_evidence'],
    ['incomplete', f => incompleteReview(f,'来源文件无法读取。'),'review_incomplete'],
    ['absent', () => '', 'invalid_review_evidence'],
    ['short completed report', f => reviewResult(f,'第二段删一句套话。'), null],
  ]) await t.test(name,async t=>{
    let raw, reviews = 0;
    const run = await setupWithOwnerReview(t, {
      runReviewer:async (_agent,prompt) => { reviews++; return raw = reply(reviewPackage(prompt)); },
      runWriter:async (_agent,directory) => {
        await writeFile(join(directory,'final.md'),'受控正文'); await writeFile(join(directory,'final.wx.html'),'<p>受控正文</p>');
        return '{"title":"有待核验的稿件"}';
      },
    });
    run.operations.pushSignals({signals:[signal('1','2026-11-25T01:00:00Z')]});
    run.choose((await run.operations.topicRound('wechat')).report.reportId,'topic-1');
    assert.equal(await run.operations.writeChosenDrafts(),true);
    const state = run.operations.overview();
    const report = run.kernel.departmentReports('owner',0).at(-1);
    if (reason) {
      assert.equal(state.jobs[0].state,'blocked');
      assert.ok(state.publications.every(item=>item.state==='held'),'a failed requested review cannot reactivate an earlier upload choice');
      assert.equal(state.contentReviews[0].state,'unknown');
      assert.equal(state.contentReviews[0].result.reason,reason);
      assert.equal(state.contentReviews[0].result.raw,raw);
      assert.equal(state.contentReviews[0].result.diagnostic,reason === 'review_incomplete' ? '来源文件无法读取。' : undefined);
      assert.equal(report.kind,'blocked');
      assert.match(report.summary,/审稿没有交回报告/);
    } else {
      assert.equal(state.jobs[0].state,'complete');
      assert.equal(state.contentReviews[0].state,'passed');
      assert.equal(state.contentReviews[0].result.report,'第二段删一句套话。');
      assert.equal(state.contentReviews[0].result.reviewId,state.contentReviews[0].reviewId);
      assert.equal(report.kind,'decision');
      assert.ok(report.decision.options.some(option=>option.id==='publish'));
    }
    assert.equal(await run.operations.writeChosenDrafts(),false);
    assert.equal(reviews,1);
  });
});

test('a retained native advisory message is still not a completed review after process restart', async t => {
  let calls = 0;
  const raw = '这次没有读到稿件，审稿未完成。'.repeat(8);
  const run = await setupWithOwnerReview(t, {disk:true,workspaceRegistry:true,runReviewer:async()=>{ calls++; return raw; }});
  assert.equal(run.command('ActivateCharter',{purpose:'Verify retained reviewer output',reportIntervalMs:60000}).verdict,'allow');
  assert.equal(run.command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}}).verdict,'allow');
  const {draftId} = run.operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.com/source']});
  assert.equal(await run.operations.writeChosenDrafts(),true);
  const review = run.operations.overview().contentReviews[0];
  const operationId = 'operations-review:' + review.reviewId;
  const native = run.config.workspaces.sessionForOperation(operationId).uses.find(u=>u.operationId===operationId);
  assert.equal(native.receipt.outcome,'completed','the native call itself exited and returned output');
  const db = run.storage.db;
  // Recreate the persisted gap after an exact native receipt, before the domain interpreted it.
  db.prepare("UPDATE operations_draft_jobs SET state='pending',reason='automatic_review_recovery' WHERE draft_id=?").run(draftId);
  db.prepare("UPDATE content_reviews SET result_json=NULL WHERE review_id=?").run(review.reviewId);
  run.storage.close();
  const storage = await Storage.open(run.storagePath);
  t.after(()=>storage.close());
  const restarted = new Operations(storage.db,new Governance(storage,{now:run.config.now}),'owner',{
    ...run.config,workspaces:new WorkspaceRegistry(storage.db,'owner',{dataDirectory:join(run.root,'data'),now:run.config.now}),
  });
  assert.equal(await restarted.writeChosenDrafts(),true);
  const recovered = restarted.overview();
  assert.equal(recovered.jobs[0].state,'blocked');
  assert.equal(recovered.contentReviews.length,1);
  assert.equal(recovered.contentReviews[0].reviewId,review.reviewId);
  assert.equal(recovered.contentReviews[0].result.raw,raw);
  assert.ok(recovered.publications.every(item=>item.state==='held'));
  assert.equal(await restarted.publishApproved(),false);
  assert.equal(calls,1,'validating a retained native reply must not run the reviewer again');
});

test('historical unbound reports stay readable but cannot mint an upload decision', async t => {
  for (const recoveryReason of ['review_finalization','automatic_review_recovery']) await t.test(recoveryReason,async t=>{
    const run = await setupWithOwnerReview(t, {runWriter:async (_agent,directory)=>{
      await writeFile(join(directory,'final.md'),'# 保存的旧稿');
      await writeFile(join(directory,'final.wx.html'),'<p>保存的旧稿</p>');
      return '{"title":"保存的旧稿"}';
    }});
    const {draftId} = run.operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.test/source']});
    assert.equal(await run.operations.writeChosenDrafts(),true);
    const [review] = run.operations.overview().contentReviews;
    const db = run.storage.db;
    db.prepare("UPDATE content_reviews SET result_json=? WHERE review_id=?")
      .run(JSON.stringify({version:2,packageDigest:review.packageDigest,report:'旧版已存报告。'}),review.reviewId);
    db.exec('DELETE FROM operations_draft_approval_targets; DELETE FROM draft_approvals; DELETE FROM operations_publications;');
    db.prepare("UPDATE operations_draft_jobs SET state='pending',reason=? WHERE draft_id=?").run(recoveryReason,draftId);
    assert.equal(await run.operations.writeChosenDrafts(),true);
    const recovered = run.operations.overview();
    assert.equal(recovered.jobs[0].state,'blocked');
    assert.equal(recovered.contentReviews[0].result.report,'旧版已存报告。');
    assert.equal(recovered.publications.length,0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM draft_approvals').get().n,0);
    assert.equal(await run.operations.writeChosenDrafts(),false);
    assert.equal(run.reviews.length,1);
  });
});

test('a new revision is delivered to the Owner even without a completed review; review remains version-bound', async t => {
  for (const [secondCompletes,legacy] of [[false,false],[true,false],[false,true]]) await t.test(
    legacy ? 'unbound historic report does not authorize a new upload choice'
      : secondCompletes ? 'the first completion is on the revision' : 'the revision also has no report',async t=>{
    let writes = 0;
    const received = [];
    const run = await setup(t, {
      runWriter:async (_agent,directory,prompt)=>{
        if (writes) assert.match(prompt,/老板的话：把第一段写短/);
        await writeFile(join(directory,'final.md'),'# 第 ' + ++writes + ' 版正文');
        await writeFile(join(directory,'final.wx.html'),'<p>第 ' + writes + ' 版正文</p>');
        return '{"title":"还没交审稿报告的稿子"}';
      },
      runReviewer:async(_agent,prompt)=>{
        const frozen = reviewPackage(prompt);
        received.push(frozen);
        return secondCompletes && received.length === 2
          ? reviewResult(frozen,'第二版建议保留短开头。') : incompleteReview(frozen,'来源没读完。');
      },
    });
    const {draftId} = run.operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.test/source']});
    assert.equal(await run.operations.writeChosenDrafts(),true);
    assert.equal((await run.operations.requestReview({draftId})).status,'queued');
    assert.equal(await run.operations.writeChosenDrafts(),true);
    assert.equal(run.operations.overview().jobs[0].state,'blocked');
    assert.ok(run.operations.overview().publications.every(item=>item.state==='held'));
    if (legacy) {
      const old = run.operations.overview().contentReviews[0];
      run.storage.db.prepare("UPDATE content_reviews SET state='passed',result_json=? WHERE review_id=?")
        .run(JSON.stringify({version:2,packageDigest:old.packageDigest,report:'历史上误登记的不完整报告。'}),old.reviewId);
    }
    assert.equal(run.operations.reviseDraft({draftId,note:'把第一段写短'}),true,'explicit Owner edits are still allowed');
    assert.equal(await run.operations.writeChosenDrafts(),true);
    assert.deepEqual([writes,received.length],[2,1],'revising does not request a review implicitly');
    const ownerReady=run.kernel.departmentReports('owner',0).at(-1);
    assert.match(ownerReady.summary,/改好了/);
    assert.ok(ownerReady.decision.options.some(option=>option.id==='publish'));
    assert.equal(run.operations.draftStatus(draftId).status,'in_review');
    assert.equal((await run.operations.requestReview({draftId})).status,'queued');
    assert.equal(await run.operations.writeChosenDrafts(),true);
    const view = run.operations.overview();
    assert.deepEqual([writes,received.length],[2,2]);
    assert.notEqual(received[1].packageDigest,received[0].packageDigest);
    assert.notEqual(received[1].reviewId,received[0].reviewId);
    assert.equal(view.jobs[0].revision,1);
    assert.equal(view.jobs[0].state,secondCompletes ? 'complete' : 'blocked');
    assert.equal(view.publications[0].state,secondCompletes ? 'waiting' : 'held');
    assert.equal(await run.operations.publishApproved(),false,'neither reviewing nor revising authorizes upload');
    assert.equal(view.contentReviews.filter(review=>review.state==='passed').length,secondCompletes || legacy ? 1 : 0);
    assert.equal(run.storage.db.prepare('SELECT count(*) AS n FROM draft_approvals a JOIN department_reports r ON r.owner_id=a.owner_id AND r.report_id=a.report_id WHERE r.superseded_at IS NULL').get().n,secondCompletes ? 1 : 0);
  });
});

test('a draft without saved sources is not sent to review or offered for upload', async t => {
  const run = await setupWithOwnerReview(t, {sources:false});
  run.operations.pushSignals({signals:[signal('1','2026-11-25T01:00:00Z')]});
  run.choose((await run.operations.topicRound('wechat')).report.reportId,'topic-1');
  await run.operations.writeChosenDrafts();
  assert.equal(run.reviews.length,0);
  assert.ok(run.operations.overview().publications.every(item=>item.state==='held'));
  assert.equal(run.storage.db.prepare('SELECT count(*) AS n FROM draft_approvals').get().n,0);
  assert.equal(run.operations.overview().jobs[0].state,'blocked');
  assert.match(run.kernel.departmentReports('owner',0).at(-1).summary,/没有保存 sources\/ 素材原文/);
});

test('whitespace-only sources still count as missing evidence without inlining them', async t => {
  const run = await setupWithOwnerReview(t, {runWriter:async (_agent,directory) => {
    await mkdir(join(directory,'sources'),{recursive:true});
    await writeFile(join(directory,'sources','source.md'),'  \n\t\n');
    await writeFile(join(directory,'final.md'),'正文');
    return '{"title":"空白来源"}';
  }});
  run.operations.pushSignals({signals:[signal('1','2026-11-25T01:00:00Z')]});
  run.choose((await run.operations.topicRound('wechat')).report.reportId,'topic-1');
  await run.operations.writeChosenDrafts();
  assert.equal(run.reviews.length,0);
  assert.equal(run.operations.overview().jobs[0].state,'blocked');
  assert.match(run.kernel.departmentReports('owner',0).at(-1).summary,/没有保存 sources\/ 素材原文/);
  assert.equal(run.operations.overview().contentReviews[0].state,'unknown');
});

test('the Owner decides after one review, and a revision he asks for comes back to him without a second review', async t => {
  let writeCalls = 0, reviewCalls = 0;
  const writerPrompts = [], published = [];
  const run = await setupWithOwnerReview(t, {runWriter:async (_agent,directory,prompt) => {
    writerPrompts.push(prompt);
    writeCalls++;
    await writeFile(join(directory,'final.md'),'正文版本 '+writeCalls);
    await writeFile(join(directory,'final.wx.html'),'<p>正文版本 '+writeCalls+'</p>');
    return '{"title":"受控稿件 '+writeCalls+'"}';
  },runReviewer:async (_agent,prompt) => { reviewCalls++; return reviewResult(reviewPackage(prompt)); },
  runPublish:async (host,directory,article) => {
    published.push({host,article,text:await readFile(join(directory,'final.md'),'utf8')});
    return {mediaId:'media-1',images:0};
  }});
  run.storage.db.prepare("INSERT INTO hosts(owner_id,alias,label,note,added_at) VALUES ('owner','aliyun','阿里云','',1)").run();
  assert.equal(run.operations.setPublishHost('wechat','aliyun',fixturePublishAccount),'ok');
  run.operations.pushSignals({signals:[signal('1','2026-11-25T01:00:00Z')]});
  run.choose((await run.operations.topicRound('wechat')).report.reportId,'topic-1');
  assert.equal(await run.operations.writeChosenDrafts(),true);
  const first = run.kernel.departmentReports('owner',0).at(-1);
  assert.deepEqual([first.kind,first.decision.recommendedOptionId,writeCalls,reviewCalls],['decision','revise',1,1]);
  const review = run.operations.overview().contentReviews[0];
  assert.deepEqual([review.state,review.result.version],['passed',2]);
  assert.match(review.result.report,/第二段可以收紧/);

  assert.equal(run.choose(first.reportId,'revise').verdict,'allow');
  assert.equal(await run.operations.publishApproved(),true);
  assert.equal(published.length,0,'asking for a revision never uploads');
  const revising = run.operations.overview().jobs[0];
  assert.deepEqual([revising.stage,revising.state,revising.revision,revising.reason],['write','pending',1,'owner_revision']);
  assert.deepEqual([run.operations.overview().publications[0].state,run.operations.overview().publications[0].detail],['held','revising']);

  assert.equal(await run.operations.writeChosenDrafts(),true);
  assert.deepEqual([writeCalls,reviewCalls],[2,1],'the revision is not reviewed again');
  assert.match(writerPrompts[1],/老板要你修改本篇/);
  assert.match(writerPrompts[1],/审稿报告：\n## 审稿报告/);
  assert.match(writerPrompts[1],/第二段可以收紧/);
  assert.doesNotMatch(writerPrompts[1],/Owner 的话/);
  const second = run.kernel.departmentReports('owner',0).at(-1);
  assert.notEqual(second.reportId,first.reportId);
  assert.notEqual(second.factKey,first.factKey);
  assert.match(second.summary,/《受控稿件 2》按你的意思改好了，没有再审稿.*要推到公众号草稿箱，还是再改一版/);
  assert.deepEqual([second.decision.recommendedOptionId,second.decision.options.map(option => option.id)],['publish',['publish','revise','hold']]);
  assert.deepEqual([run.operations.overview().jobs[0].state,run.operations.overview().jobs[0].reason],['complete','revised']);
  assert.equal(await run.operations.writeChosenDrafts(),false);
  assert.equal(run.storage.db.prepare('SELECT count(*) n FROM content_reviews').get().n,1);

  assert.equal(run.choose(second.reportId,'publish').verdict,'allow');
  assert.equal(await run.operations.publishApproved(),true);
  assert.deepEqual(published.map(item => [item.host,item.article.title,item.text]),[['aliyun','受控稿件 2','正文版本 2']]);
  assert.equal(run.operations.overview().publications[0].state,'published');
});

test('explicit revision retry keeps unchanged and partially edited drafts in the original review scope', async t => {
  for(const variant of ['unchanged','changed','interrupted finalization']) await t.test(variant,async t=>{
  const partial=variant!=='unchanged';
  const calls=[];
  const checkpoint={afterSeq:7,promptDigest:'e'.repeat(64)};
  const run=await setupWithOwnerReview(t,{workspaceRegistry:true,writer:{kind:'dsh',bin:'/fixture/dsh'},
    observeDshTurn:async (_native,saved)=>{assert.deepEqual(saved,checkpoint);return {state:'idle'};},
    runWriter:async (agent,directory,prompt,_signal,_record,turn)=>{
      calls.push({directory,prompt,native:turn.sessionId});
      nativeReceipt(agent,turn,'fixture-revision-'+calls.length);
      if(calls.length===2){
        if(partial)await writeFile(join(directory,'final.md'),'# 已改但未交付');
        turn.onDshTurn(checkpoint);
        throw new Error('DSH Desktop turn did not finish; its outcome needs checking');
      }
      if(partial&&calls.length===3){
        const baseDigest=prompt.match(/"baseDigest":"([a-f0-9]{64})"/)?.[1];
        assert.ok(baseDigest);
        assert.match(prompt,/已改但未交付/);
        assert.match(prompt,/系统会保存你交回的正文/);
        return JSON.stringify({baseDigest,title:'改过的稿',markdown:'# 改过的稿\n\n'+'有据可查的事实。'.repeat(15)});
      }
      await writeFile(join(directory,'final.md'),calls.length===1?'# 原稿':'# 改过的稿');
      return calls.length===1?'{"title":"原稿"}':'{"title":"改过的稿"}';
    }});
  assert.equal(run.command('ActivateCharter',{purpose:'Verify revision retry',reportIntervalMs:60000}).verdict,'allow');
  assert.equal(run.command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}}).verdict,'allow');
  const accepted=run.operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.com/source']});
  assert.equal(accepted.status,'accepted');
  const draftId=accepted.draftId;
  await run.operations.writeChosenDrafts();
  assert.equal(run.operations.draftLifecycle(draftId).review.state,'passed');
  assert.equal(run.operations.reviseDraft({draftId,note:'保留这个老板的修改要求'}),true);
  await run.operations.writeChosenDrafts();
  assert.equal(await run.operations.checkUnknownDrafts(),true);
  const blocked=run.operations.draftLifecycle(draftId);
  assert.equal(blocked.job.reason,'writer_ended_without_verified_package');
  assert.equal(await readFile(join(blocked.draft.directory,'final.md'),'utf8'),partial?'# 已改但未交付':'# 原稿');
  assert.deepEqual(run.operations.retryShownStoppedWrite(draftId,blocked.stoppedWriteUpdatedAt),{ok:true,stage:'write'});
  assert.equal(run.operations.draftLifecycle(draftId).job.revision,2);
  assert.equal(run.operations.retryShownStoppedWrite(draftId,blocked.stoppedWriteUpdatedAt).ok,false);
  if(variant==='interrupted finalization'){
    const registry=run.config.workspaces;
    const save=registry.saveArtifact.bind(registry);
    let called=false;
    t.mock.method(registry,'saveArtifact',input=>{
      if(!called&&input.operationId.includes(':handed-off:file:')){
        called=true;
        throw new Error('fixture interrupted after new Markdown was saved');
      }
      return save(input);
    });
    await run.operations.writeChosenDrafts();
    assert.equal(run.operations.draftLifecycle(draftId).job.state,'blocked');
    assert.equal((await run.operations.retryDraftAfterCheck(draftId)).ok,true);
    assert.equal(run.operations.draftLifecycle(draftId).job.reason,'retained_writer_receipt');
  }
  await run.operations.writeChosenDrafts();
  assert.equal(calls.length,3,'recovering a durable receipt cannot invoke the writer again');
  assert.equal(calls[2].directory,calls[0].directory);
  assert.equal(calls[2].native,null);
  assert.match(calls[2].prompt,/审稿(?:报告|意见)：/);
  assert.match(calls[2].prompt,/保留这个老板的修改要求/);
  assert.match(await readFile(join(calls[2].directory,'final.md'),'utf8'),/^# 改过的稿/);
  assert.equal(run.operations.overview().contentReviews.length,1);
  });
});

test('a revision whose turn never landed is not reported as 改完了 after the department checks it stopped', async t => {
  let writeCalls = 0;
  const run = await setupWithOwnerReview(t, { runWriter: async (_agent, directory) => {
    writeCalls++;
    if (writeCalls === 1) {
      await writeFile(join(directory, 'final.md'), '版本一正文');
      await writeFile(join(directory, 'final.wx.html'), '<p>版本一正文</p>');
      return '{"title":"受控稿件"}';
    }
    // The revision turn stopped before it touched the folder: it still holds the article the reviewer read.
    throw new Error('dsh turn ended without a receipt');
  } });
  run.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
  run.choose((await run.operations.topicRound('wechat')).report.reportId, 'topic-1');
  assert.equal(await run.operations.writeChosenDrafts(), true);
  const first = run.kernel.departmentReports('owner', 0).at(-1);
  assert.equal(first.decision.recommendedOptionId, 'revise');
  assert.equal(run.choose(first.reportId, 'revise').verdict, 'allow');
  assert.equal(await run.operations.publishApproved(), true);
  await run.operations.writeChosenDrafts();
  const draftId = run.operations.overview().drafts[0].directiveId;
  const stopped = run.operations.overview().jobs[0];
  assert.deepEqual([stopped.stage, stopped.state, stopped.revision], ['write', 'blocked', 1]);
  // The department confirms the turn stopped. The folder is unchanged, so this is not a finished revision.
  assert.equal(run.operations.retryDraft(draftId, true), true);
  const retried = run.operations.overview().jobs[0];
  assert.deepEqual([retried.stage, retried.state, retried.reason], ['write', 'pending', 'explicit_write_retry'],
    'the revision is written again in a new folder instead of claiming the reviewed article was revised');
});

test('a second revision that never landed is not reported as 改完了 either', async t => {
  let writeCalls = 0;
  const run = await setupWithOwnerReview(t, { runWriter: async (_agent, directory) => {
    writeCalls++;
    if (writeCalls === 3) throw new Error('the second revision turn ended without a receipt');
    await writeFile(join(directory, 'final.md'), '正文版本 ' + writeCalls);
    await writeFile(join(directory, 'final.wx.html'), '<p>正文版本 ' + writeCalls + '</p>');
    return '{"title":"受控稿件 ' + writeCalls + '"}';
  } });
  run.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
  run.choose((await run.operations.topicRound('wechat')).report.reportId, 'topic-1');
  assert.equal(await run.operations.writeChosenDrafts(), true);
  const draftId = run.operations.overview().drafts[0].directiveId;
  const reviewed = run.kernel.departmentReports('owner', 0).at(-1);
  assert.equal(run.choose(reviewed.reportId, 'revise').verdict, 'allow');
  assert.equal(await run.operations.publishApproved(), true);
  assert.equal(await run.operations.writeChosenDrafts(), true);
  assert.equal(run.operations.overview().jobs[0].revision, 1);
  // A second revision on top of the first: the article now reads V2, and this turn never lands.
  assert.equal(run.operations.reviseDraft({ draftId }), true);
  await run.operations.writeChosenDrafts();
  const blocked = run.operations.overview().jobs[0];
  assert.deepEqual([blocked.stage, blocked.state, blocked.revision], ['write', 'blocked', 2]);
  assert.equal(run.operations.retryDraft(draftId, true), true);
  const retried = run.operations.overview().jobs[0];
  assert.deepEqual([retried.stage, retried.state, retried.reason], ['write', 'pending', 'explicit_write_retry'],
    'V2 is not the revision this turn was asked for, so it is written again instead of reported as 改完了');
});

test('a revision that landed before its receipt was lost goes back to the Owner without a second review', async t => {
  let writeCalls = 0, reviewCalls = 0;
  const run = await setupWithOwnerReview(t, { runWriter: async (_agent, directory) => {
    writeCalls++;
    await writeFile(join(directory, 'final.md'), '正文版本 ' + writeCalls);
    await writeFile(join(directory, 'final.wx.html'), '<p>正文版本 ' + writeCalls + '</p>');
    if (writeCalls === 2) throw new Error('the revision was written, then the turn lost its receipt');
    return '{"title":"受控稿件 ' + writeCalls + '"}';
  }, runReviewer: async (_agent, prompt) => { reviewCalls++; return reviewResult(reviewPackage(prompt)); } });
  run.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
  run.choose((await run.operations.topicRound('wechat')).report.reportId, 'topic-1');
  assert.equal(await run.operations.writeChosenDrafts(), true);
  const draftId = run.operations.overview().drafts[0].directiveId;
  const reviewed = run.kernel.departmentReports('owner', 0).at(-1);
  assert.equal(run.choose(reviewed.reportId, 'revise').verdict, 'allow');
  assert.equal(await run.operations.publishApproved(), true);
  await run.operations.writeChosenDrafts();
  assert.equal(run.operations.overview().jobs[0].state, 'blocked');
  // The department checks the turn stopped and finds the new text already on disk: it goes back to him, unreviewed.
  assert.equal(run.operations.retryDraft(draftId, true), true);
  assert.deepEqual([run.operations.overview().jobs[0].stage, run.operations.overview().jobs[0].reason], ['review', 'revision_finalization']);
  assert.equal(await run.operations.writeChosenDrafts(), true);
  assert.equal(reviewCalls, 1, 'the revision is not reviewed a second time');
  assert.match(run.kernel.departmentReports('owner', 0).at(-1).summary, /按你的意思改好了，没有再审稿/);
});

test('a link the Owner sends the secretary joins today\'s readings and a later link joins a new batch', async t => {
  const run = await setup(t);
  const recorded = run.operations.collectOwnerLink({ url: 'https://mp.weixin.qq.com/s/abc', title: '一篇公众号' });
  assert.equal(recorded.day, '2026-11-26');
  assert.deepEqual(run.operations.signals(recorded.day).map(item => [item.source, item.title, item.url]),
    [['owner', '一篇公众号', 'https://mp.weixin.qq.com/s/abc']]);
  // The link is the identity; the title is just what is shown.
  assert.equal(run.operations.collectOwnerLink({ url: 'https://mp.weixin.qq.com/s/abc', title: '换个标题' }).received, 0,
    'sending the same link again updates it instead of recording it twice');
  const round = await run.operations.topicRound('wechat');
  assert.equal(round.status, 'recorded');
  assert.deepEqual(round.items, 1, 'the round reads the link he just sent');
  assert.deepEqual(run.operations.unconsumedReadings('wechat').length, 0, 'the round consumed what it read');
  // Another link the same day, after the round: it joins a new batch of that day instead of waiting for tomorrow.
  run.operations.collectOwnerLink({ url: 'https://mp.weixin.qq.com/s/def', title: '第二篇' });
  const next = await run.operations.topicRound('wechat');
  assert.equal(next.status, 'recorded');
  assert.deepEqual(next.items, 1, 'only the new link is read again');
  assert.notEqual(next.day, undefined);
  assert.deepEqual(run.operations.unconsumedReadings('wechat').length, 0);
  const rounds = run.kernel.departmentReports('owner', 0).filter(report => report.factKey.startsWith('wechat-topics-'));
  assert.deepEqual(rounds.map(report => report.factKey), ['wechat-topics-2026-11-26', 'wechat-topics-2026-11-26-2'],
    'the two batches of one day are separate decisions');
});

test('links the Owner sends with 写这篇 become one draft without a topic round', async t => {
  const prompts = [];
  const run = await setup(t, { runWriter: async (_agent, directory, prompt) => {
    prompts.push(prompt);
    await writeFile(join(directory, 'final.md'), '按链接写的正文 ' + prompts.length);
    await writeFile(join(directory, 'final.wx.html'), '<p>按链接写的正文</p>');
    return '{"title":"三个链接写成的文章"}';
  } });
  const started = run.operations.startDraftFromLinks({ projectId: 'wechat',
    urls: ['https://mp.weixin.qq.com/s/a', 'https://mp.weixin.qq.com/s/b', 'https://mp.weixin.qq.com/s/c'],
    title: 'AI 之后', angle: '讲验证为什么是瓶颈', note: '写这三个链接，重点讲验证' });
  assert.equal(started.status, 'accepted');
  assert.equal(started.links, 3);
  assert.equal(run.kernel.departmentReports('owner', 0).filter(report => report.factKey.startsWith('wechat-topics-')).length, 0,
    'he did not ask what to write, so no candidate list is made');
  assert.equal(await run.operations.writeChosenDrafts(), true);
  assert.equal(prompts.length, 1, 'three links are material for one article, not one article each');
  for (const slug of ['a', 'b', 'c']) assert.match(prompts[0], new RegExp('mp\\.weixin\\.qq\\.com/s/' + slug));
  assert.match(prompts[0], /^标题：AI 之后\n写这三个链接，重点讲验证\n讲验证为什么是瓶颈\n/);
  assert.equal(run.operations.overview().drafts[0].directiveId, started.draftId);
  // A first draft is still reviewed before he sees it; that is the department's check, not a question to him.
  assert.deepEqual([run.operations.overview().jobs[0].stage, run.operations.overview().jobs[0].state], ['review', 'complete']);
  const recheck = await run.operations.requestReview({ draftId: started.draftId, operationId:'explicit-review-existing-links' });
  assert.equal(recheck.status, 'queued');
  assert.equal(await run.operations.writeChosenDrafts(), true);
  assert.equal(prompts.length, 1, 'manual re-review of the frozen direct-link article must not run the writer again');
  const frozen = run.storage.db.prepare('SELECT state, snapshot_json FROM content_reviews WHERE review_id=?').get(recheck.reviewId);
  assert.equal(frozen.state, 'passed', 'the review must actually finish against the same frozen topic');
  assert.deepEqual(JSON.parse(frozen.snapshot_json).topic.urls,
    ['https://mp.weixin.qq.com/s/a', 'https://mp.weixin.qq.com/s/b', 'https://mp.weixin.qq.com/s/c']);
  // Another request starts its own draft instead of reusing this one.
  const second = run.operations.startDraftFromLinks({ projectId: 'wechat', urls: ['https://mp.weixin.qq.com/s/d'] });
  assert.notEqual(second.draftId, started.draftId);
});

test('a committed direct draft survives a crash before the secretary receipt without duplicating work', async t => {
  const run = await setup(t, { disk: true });
  assert.equal(run.command('ActivateCharter', { purpose: 'Draft receipt recovery', reportIntervalMs: 60000 }).verdict, 'allow');
  run.storage.db.prepare("INSERT INTO project_department(owner_id,project_id,department) VALUES ('owner','wechat','operations')").run();
  const args = ['collect', 'https://example.com/article', '--write', '--title', 'Fixture draft'];
  const message = { id: 'owner-draft-replay', origin: 'owner', text: '请写这篇', texts: ['请写这篇'], messageIds: ['owner-draft-replay'] };
  const secretary = (storage, kernel, operations) => {
    const instance = new SecretaryAgent(storage.db, kernel, 'owner', { workspace: run.root, operations, now: run.config.now });
    instance.toolMessage = message;
    return instance;
  };
  const first = secretary(run.storage, run.kernel, run.operations);
  first.say(message.text, message.id);
  // Fail exactly after the draft, acceptance report and queue commit, before the outer tool receipt completes.
  run.storage.db.exec(`CREATE TEMP TRIGGER interrupt_tool_receipt BEFORE UPDATE ON secretary_tool_receipts
    WHEN NEW.state = 'completed' BEGIN SELECT RAISE(ABORT, 'fixture interrupted receipt'); END`);
  await assert.rejects(first.invokeTool(args, []), /fixture interrupted receipt/);
  const rows = run.storage.db.prepare('SELECT draft_id, operation_id FROM operations_owner_briefs').all();
  assert.equal(rows.length, 1);
  const { draft_id: draftId, operation_id: operationId } = rows[0];
  assert.match(operationId, /^secretary-intake-[a-f0-9]+$/);
  assert.equal(run.storage.db.prepare('SELECT state FROM secretary_tool_receipts WHERE operation_id=?').get(operationId).state, 'started');
  // A replay is a receipt lookup, not authorization to reactivate the project.
  run.storage.db.prepare("UPDATE projects SET state='paused' WHERE owner_id='owner' AND id='wechat'").run();
  run.storage.close();

  const reopened = await Storage.open(run.storagePath);
  t.after(() => reopened.close());
  const kernel = new Governance(reopened, { now: run.config.now });
  const operations = new Operations(reopened.db, kernel, 'owner', run.config);
  const resumed = secretary(reopened, kernel, operations);
  const result = await resumed.invokeTool(['collect', 'https://example.com/article', '--write', '--title', 'Rephrased fixture draft'], []);
  assert.equal(result.ok, true);
  assert.ok(result.output.endsWith('稿件 id=' + draftId));
  assert.deepEqual(await resumed.invokeTool(args, []), result);
  assert.equal(reopened.db.prepare("SELECT state FROM projects WHERE owner_id='owner' AND id='wechat'").get().state, 'paused');
  assert.equal(reopened.db.prepare("SELECT count(*) AS n FROM operations_owner_briefs").get().n, 1);
  assert.equal(reopened.db.prepare("SELECT count(*) AS n FROM operations_draft_jobs").get().n, 1);
  assert.equal(reopened.db.prepare("SELECT count(*) AS n FROM department_reports WHERE fact_key=?").get(draftId).n, 1);
  assert.deepEqual(operations.startDraftFromLinks({ projectId: 'wechat', operationId,
    urls: ['https://example.com/article'], title: 'Different title' }), { status: 'denied', reason: 'operation_payload_conflict' });
});

test('Lab to editorial requires a committed report and freezes it; retry keeps the same handoff and stale scope cannot proceed', async t => {
  const prompts = [], frozenSources = [];
  const run = await setupWithOwnerReview(t, { runWriter: async (_agent, directory, prompt) => {
    prompts.push(prompt);
    const name = prompt.match(/实验室研究工单：([^\n]+)/)?.[1];
    frozenSources.push(JSON.parse(await readFile(join(directory,'sources','lab-' + name + '.json'),'utf8')));
    await writeFile(join(directory, 'final.md'), '实测正文在固定快照。');
    await writeFile(join(directory, 'final.wx.html'), '<p>实测试验正文</p>');
    return '{"title":"实测正文"}';
  } });
  const {clock,storage,kernel,operations,command}=run;
  await mkdir(join(run.root,'lab'),{recursive:true});
  assert.equal(command('CreateProject',{title:'实验室',workspace:join(run.root,'lab')},'lab').verdict,'allow');
  assert.equal(command('ActivateCharter',{purpose:'Prepare one source fixture',reportIntervalMs:60000},'lab').verdict,'allow');
  assert.equal(command('RecordProjectDirective',{kind:'handover',payload:{department:'lab'}},'lab').verdict,'allow');
  const output = {summary:'Only this accepted finding was approved.',facts:[{claim:'Fixture finding',source:'fixture-A'}],inferences:[],
    unknowns:[],counterEvidence:[],recommendation:{action:'park',reason:'Bounded example',nextStep:'None',estimatedUnits:0,stopCondition:'Report ready'}};
  let calls=0;
  const lab=new IdeaExploration(storage.db,kernel,{now:()=>clock.value,agentFor:()=>({kind:'codex',bin:'/fixture/codex'}),
    runAgent:async()=>{calls++;return JSON.stringify(output);}});
  assert.equal(lab.capture('owner',{ideaId:'versioned-lab',text:'Use a bounded fixture',messageId:'versioned-lab-message'}).status,'captured');
  const accepted = lab.start('owner',{requestId:'versioned-lab-request',ideaId:'versioned-lab',expectedVersion:1,projectId:'lab',
    question:'Check the supplied fixture',criteria:'One grounded result',maxUnits:1,maxAttempts:1,
    deadline:clock.value+60000,reviewAt:clock.value+60000});
  assert.equal(accepted.status,'accepted');
  const tickets = new TicketIndex(storage.db,'owner',()=>clock.value);
  tickets.indexDepartmentRecords();
  const ticket = tickets.forRecord('exploration',accepted.explorationId).key;
  assert.deepEqual(operations.startDraftFromLinks({projectId:'wechat',operationId:'research-handoff',research:[ticket,'PP-00009']}),
    {status:'denied',reason:'research_ticket_not_found',tickets:['PP-00009']});
  assert.equal(operations.startDraftFromLinks({projectId:'wechat',research:[ticket]}).reason,'research_operation_id_required');
  assert.equal(operations.startDraftFromLinks({projectId:'wechat',operationId:'research-handoff',research:[ticket]}).reason,'research_report_not_committed');
  assert.equal(operations.overview().drafts.length,0);
  assert.equal(await lab.tick(),true);
  const oldReport = lab.detail('owner','versioned-lab').reports[0];
  assert.ok(oldReport?.digest,'the positive control uses a real committed Lab report');
  let result = operations.startDraftFromLinks({projectId:'wechat',operationId:'research-handoff',research:[ticket],
    expectedResearchDigests:{[ticket]:'e'.repeat(64)}});
  assert.equal(result.reason,'research_report_version_conflict');
  const input = {projectId:'wechat',operationId:'research-handoff',research:[ticket,ticket],
    expectedResearchDigests:{[ticket]:oldReport.digest},note:'写成实测'};
  result=operations.startDraftFromLinks(input);
  assert.equal(result.status,'accepted');
  assert.match(result.ticketKey,/^[A-Z][A-Z0-9]*-\d+$/,'the accepted handoff names its new editorial ticket');
  const restarted = new Operations(storage.db,kernel,'owner',run.config);
  assert.deepEqual(restarted.startDraftFromLinks(input),result,'a lost dispatch reply returns the same draft after restart');
  assert.equal(await restarted.writeChosenDrafts(),true);
  assert.deepEqual([calls,prompts.length,frozenSources.length],[1,1,1]);
  assert.equal(frozenSources[0].digest,oldReport.digest);
  assert.equal(frozenSources[0].body.summary,output.summary);
  assert.match(prompts[0], /交接时冻结/);
  assert.doesNotMatch(prompts[0], /read_research/);
  assert.equal(restarted.draftLifecycle(result.draftId).review,null);
  assert.equal((await restarted.requestReview({draftId:result.draftId})).status,'queued');
  assert.equal(await restarted.writeChosenDrafts(),true);
  assert.equal(restarted.draftLifecycle(result.draftId).review.state,'passed');

  // This (test) owner revokes the research scope by parking it; the original snapshot is retained but cannot proceed.
  const stillCurrent = lab.detail('owner','versioned-lab');
  assert.equal(lab.decide('owner',{decisionId:'park-versioned-lab',ideaId:'versioned-lab',expectedVersion:stillCurrent.version,
    reason:'Withdraw this test source',action:'park',reportDigest:oldReport.digest}).status,'decided');
  assert.equal(restarted.reviseDraft({draftId:result.draftId,note:'Try a new revision'}),false);
  assert.equal((await restarted.requestReview({draftId:result.draftId})).reason,'draft_not_reviewable');
  assert.deepEqual(restarted.startDraftFromLinks(input),result,'replay must not bind the old operation to a new report or draft');
  assert.equal(restarted.startDraftFromLinks({...input,operationId:'different-handoff'}).reason,'research_report_not_committed');
  assert.equal(restarted.overview().drafts.length,1);
});

test('several links sent at once are all read by the one owed round', async t => {
  const run = await setup(t);
  for (const slug of ['a', 'b', 'c']) run.operations.collectOwnerLink({ url: 'https://mp.weixin.qq.com/s/' + slug, title: slug });
  assert.equal(run.operations.unconsumedReadings('wechat').length, 3);
  const first = run.operations.requestTopicRound('wechat');
  const second = run.operations.requestTopicRound('wechat');
  assert.equal(second.requestId, first.requestId, 'one pending request per project can include the other links');
  assert.equal(await run.operations.runRequestedRounds(), true);
  assert.equal(run.operations.unconsumedReadings('wechat').length, 0);
  for (const slug of ['a', 'b', 'c']) assert.match(run.prompts[0], new RegExp('mp\\.weixin\\.qq\\.com/s/' + slug));
});

test('a round asked for while the department is busy runs after it instead of being dropped', async t => {
  let release;
  let blocked = true;
  const run = await setup(t, { runAgent: async (_agent, prompt) => {
    run.prompts.push(prompt);
    if (blocked) { blocked = false; await new Promise(resolve => { release = resolve; }); }
    return topics(promptRefs(prompt));
  } });
  run.operations.collectOwnerLink({ url: 'https://mp.weixin.qq.com/s/a' });
  const running = run.operations.topicRound('wechat');
  while (!release) await new Promise(resolve => setTimeout(resolve, 0));
  run.operations.collectOwnerLink({ url: 'https://mp.weixin.qq.com/s/b' });
  assert.equal(run.operations.requestTopicRound('wechat').status, 'accepted');
  assert.equal(await run.operations.runRequestedRounds(), false, 'the department is still reading the first round');
  release();
  assert.equal((await running).status, 'recorded');
  run.clock.value += 6_000;
  assert.equal(await run.operations.runRequestedRounds(), true, 'the owed round runs once the department is free');
  assert.equal(run.operations.unconsumedReadings('wechat').length, 0, 'the link sent during the round is read too');
});

test('another link queues a fresh request when an owed round is already reading', async t => {
  let release;
  const entered = Promise.withResolvers();
  const run = await setup(t, { workspaceRegistry: true, runAgent: async (_agent, prompt) => {
    run.prompts.push(prompt);
    if (run.prompts.length === 1) await new Promise(resolve => { release = resolve; entered.resolve(true); });
    return topics(promptRefs(prompt));
  } });
  assert.equal(run.command('ActivateCharter', { purpose: 'Read new links', reportIntervalMs: 60000 }).verdict, 'allow');
  run.operations.collectOwnerLink({ url: 'https://mp.weixin.qq.com/s/a' });
  const first = run.operations.requestTopicRound('wechat');
  const running = run.operations.runRequestedRounds();
  assert.equal(await Promise.race([entered.promise, running.then(() => false)]), true,
    run.kernel.departmentReports('owner', 0).at(-1)?.summary);
  run.operations.collectOwnerLink({ url: 'https://mp.weixin.qq.com/s/b' });
  const second = run.operations.requestTopicRound('wechat');
  release();
  assert.equal(await running, true);
  assert.notEqual(second.requestId, first.requestId);
  run.clock.value += 6_000;
  assert.equal(await run.operations.runRequestedRounds(), true);
  assert.match(run.prompts[1], /mp\.weixin\.qq\.com\/s\/b/);
  assert.doesNotMatch(run.prompts[1], /mp\.weixin\.qq\.com\/s\/a/);
});

test('an Owner link re-shared during a round keeps its sequence and is not consumed again', async t => {
  let release;
  const run = await setup(t, { runAgent: async (_agent, prompt) => {
    run.prompts.push(prompt);
    if (run.prompts.length === 1) await new Promise(resolve => { release = resolve; });
    return topics(promptRefs(prompt));
  } });
  const url = 'https://mp.weixin.qq.com/s/reshared';
  const first = run.operations.collectOwnerLink({ url, text: '旧摘录' });
  const running = run.operations.topicRound('wechat');
  while (!release) await new Promise(resolve => setTimeout(resolve, 0));
  run.clock.value += 86_400_000;
  const second = run.operations.collectOwnerLink({ url, text: '新摘录' });
  assert.equal(second.received, 0);
  assert.equal(run.operations.signals(first.day)[0].text, '新摘录');
  release();
  assert.equal((await running).status, 'recorded');
  assert.equal((await run.operations.topicRound('wechat')).status, 'empty');
  assert.equal(run.operations.setSchedule('wechat', '08:00'), true);
  assert.equal(await run.operations.runDueRounds(), true);
  assert.equal(run.prompts.length, 1);
});

test('a requested round interrupted by shutdown resumes after restart', async t => {
  const entered = Promise.withResolvers();
  const run = await setup(t, { disk: true, workspaceRegistry: true, runAgent: async (_agent, prompt, signal) => {
    run.prompts.push(prompt);
    if (run.prompts.length === 1) await new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('agent exited on shutdown'), { processExited: true })), { once: true });
      entered.resolve(true);
    });
    return topics(promptRefs(prompt));
  } });
  assert.equal(run.command('ActivateCharter', { purpose: 'Resume reading after restart', reportIntervalMs: 60000 }).verdict, 'allow');
  run.operations.collectOwnerLink({ url: 'https://mp.weixin.qq.com/s/a' });
  run.operations.requestTopicRound('wechat');
  const stop = new AbortController();
  const running = run.operations.runRequestedRounds(stop.signal);
  assert.equal(await Promise.race([entered.promise, running.then(() => false)]), true);
  stop.abort();
  assert.equal(await running, false);
  assert.equal(run.storage.db.prepare('SELECT state FROM topic_round_requests').get().state, 'pending');
  run.storage.close();
  const storage = await Storage.open(run.storagePath);
  t.after(() => storage.close());
  const kernel = new Governance(storage, { now: () => run.clock.value });
  const workspaces = new WorkspaceRegistry(storage.db, 'owner', { dataDirectory: join(run.root, 'data'), now: () => run.clock.value });
  const operations = new Operations(storage.db, kernel, 'owner', { ...run.config, workspaces });
  assert.equal(await operations.runRequestedRounds(), true);
  assert.equal(run.prompts.length, 2);
});

test('a failed owner-link draft retries from its brief and accepts a revision that only changes a picture', async t => {
  let attempts = 0;
  const run = await setup(t, { runWriter: async (_agent, directory, prompt) => {
    assert.match(prompt, /example\.com\/original/);
    if (++attempts === 1) return '{"title":"配图稿件"}';
    await mkdir(join(directory, 'shots'), { recursive: true });
    if (attempts === 2) {
      await writeFile(join(directory, 'final.md'), '# 配图稿件\n\n![图](shots/chart.png)');
      await writeFile(join(directory, 'final.wx.html'), '<img src="shots/chart.png">');
    }
    await writeFile(join(directory, 'shots', 'chart.png'), '图的版本 ' + attempts);
    return '{"title":"配图稿件"}';
  } });
  const { draftId } = run.operations.startDraftFromLinks({ projectId: 'wechat', urls: ['https://example.com/original'] });
  await run.operations.writeChosenDrafts();
  assert.equal(run.operations.overview().jobs[0].state, 'blocked');
  assert.equal(run.operations.retryDraft(draftId), true);
  await run.operations.writeChosenDrafts();
  assert.equal(run.operations.overview().jobs[0].state, 'complete');
  assert.equal(run.operations.reviseDraft({ draftId, note: '只换图' }), true);
  await run.operations.writeChosenDrafts();
  assert.equal(run.operations.overview().jobs[0].state, 'complete');
  assert.match(run.kernel.departmentReports('owner', 0).at(-1).summary, /改好了/);
});

test('a round recorded before input tracking leaves only late arrivals unread', async t => {
  const run = await setup(t);
  const day = '2026-11-25';
  run.operations.pushSignals({ signals: [signal('1', day + 'T01:00:00Z')] });
  assert.equal((await run.operations.topicRound('wechat')).status, 'recorded');
  run.storage.db.exec("DELETE FROM topic_round_inputs; UPDATE topic_rounds SET day='2026-11-25'");
  assert.deepEqual(run.operations.unconsumedReadings('wechat'), [], 'the upgrade does not replay the previous round');
  run.clock.value += 60_000;
  run.operations.pushSignals({ signals: [signal('2', day + 'T02:00:00Z')] });
  assert.equal((await run.operations.topicRound('wechat')).items, 1);
});

test('two projects asking for topics at once each get their own round', async t => {
  const run = await setup(t);
  assert.equal(run.command('CreateProject', { title: '第二号', workspace: join(run.root, 'second') }, 'second').verdict, 'allow');
  run.storage.db.prepare("INSERT INTO project_department(owner_id,project_id,department) VALUES ('owner','second','operations')").run();
  run.operations.collectOwnerLink({ url: 'https://mp.weixin.qq.com/s/shared' });
  assert.equal(run.operations.requestTopicRound('wechat').status, 'accepted');
  assert.equal(run.operations.requestTopicRound('second').status, 'accepted');
  assert.equal(await run.operations.runRequestedRounds(), true);
  run.clock.value += 6_000;
  assert.equal(await run.operations.runRequestedRounds(), true);
  const rounds = run.kernel.departmentReports('owner', 0).filter(report => report.factKey.startsWith('wechat-topics-'))
    .map(report => report.projectId).sort();
  assert.deepEqual(rounds, ['second', 'wechat'], 'both projects get their own decision, one after the other');
});

test('a legacy topic request survives restart and uses the window at execution', async t => {
  const run = await setup(t, { disk: true });
  const day = run.operations.today();
  run.operations.collectOwnerLink({ url: 'https://mp.weixin.qq.com/s/a' });
  assert.equal(run.operations.requestTopicRound('wechat').status, 'accepted');
  run.storage.db.prepare('UPDATE topic_round_requests SET day=?').run(day);
  run.storage.close();
  run.clock.value += 86_400_001;
  const storage = await Storage.open(run.storagePath);
  t.after(() => storage.close());
  const kernel = new Governance(storage, { now: () => run.clock.value });
  const operations = new Operations(storage.db, kernel, 'owner', run.config);
  operations.collectOwnerLink({ url: 'https://mp.weixin.qq.com/s/b' });
  assert.equal(await operations.runRequestedRounds(), true, 'the request made before the crash is still owed');
  assert.deepEqual(run.prompts.map(promptRefs), [['s2']]);
  assert.deepEqual(operations.unconsumedReadings('wechat').map(item => item.ref), ['s1']);
  assert.ok(kernel.departmentReports('owner', 0).some(report => report.factKey === 'wechat-topics-' + operations.today()));
});

test('a topic request waits while no agent is configured and runs by itself once one is', async t => {
  const run = await setup(t);
  run.operations.collectOwnerLink({ url: 'https://mp.weixin.qq.com/s/a' });
  run.operations.requestTopicRound('wechat');
  const agent = run.config.topicAgent;
  run.config.topicAgent = undefined;
  assert.equal(await run.operations.runRequestedRounds(), false);
  assert.equal(run.operations.unconsumedReadings('wechat').length, 1, 'nothing is read while the department has no agent');
  run.config.topicAgent = agent;
  run.clock.value += 61_000;
  assert.equal(await run.operations.runRequestedRounds(), true, 'the owed request runs by itself once the agent is back');
  assert.equal(run.operations.unconsumedReadings('wechat').length, 0);
});

test('the Owner can ask for a revision in his own words through the secretary', async t => {
  const writerPrompts = [];
  let reviewCalls = 0;
  const run = await setupWithOwnerReview(t, {runWriter:async (_agent,directory,prompt) => {
    writerPrompts.push(prompt);
    await writeFile(join(directory,'final.md'),'正文 '+writerPrompts.length);
    return '{"title":"受控稿件"}';
  },runReviewer:async (_agent,prompt) => { reviewCalls++; return reviewResult(reviewPackage(prompt)); }});
  run.operations.pushSignals({signals:[signal('1','2026-11-25T01:00:00Z')]});
  run.choose((await run.operations.topicRound('wechat')).report.reportId,'topic-1');
  await run.operations.writeChosenDrafts();
  const draftId = run.operations.overview().drafts[0].directiveId;
  const pending = run.kernel.secretaryFeed('owner',0).pendingCount;
  assert.equal(run.operations.reviseDraft({draftId:'not-a-draft'}),false);
  assert.equal(run.operations.reviseDraft({draftId,note:'开头太长，砍掉一半'}),true);
  assert.equal(run.operations.reviseDraft({draftId,note:'再改一次'}),false,'a revision already on the way is not queued twice');
  assert.equal(run.kernel.secretaryFeed('owner',0).pendingCount,pending-1,'the open question is answered by the request');
  assert.equal(await run.operations.writeChosenDrafts(),true);
  assert.match(writerPrompts[1],/老板的话：开头太长，砍掉一半/);
  assert.match(writerPrompts[1],/审稿报告：/);
  assert.equal(reviewCalls,1);
  assert.match(run.kernel.departmentReports('owner',0).at(-1).summary,/改好了，没有再审稿.*准备排版/);
  assert.equal(run.operations.reviseDraft({draftId}),true,'he can ask for another round after reading it');
});

test('a fresh approval rechecks a previously invalid target and saves the replacement receipt', async t => {
  const published = [];
  let upload = { mediaId: 'box-1', images: 2 };
  const writerPrompts = [];
  let writeCalls = 0;
  const run = await setup(t, { runWriter: async (_agent, directory, prompt) => {
    writerPrompts.push(prompt); writeCalls++;
    await writeFile(join(directory, 'final.md'), '# 第 ' + writeCalls + ' 版正文');
    await writeFile(join(directory, 'final.wx.html'), '<p>第 ' + writeCalls + ' 版正文</p>');
    return '{"title":"第 ' + writeCalls + ' 版标题"}';
  }, runPublish: async (host, directory, article) => { published.push({host,article});
    if (published.length===3) return {mediaId:'box-2',images:1};
    if (article.updateMediaId) throw new Error('公众号接口 draft/update 返回 40007：invalid media_id');
    return upload; } });
  run.storage.db.prepare("INSERT INTO hosts(owner_id,alias,label,note,added_at) VALUES ('owner','aliyun','阿里云','',1)").run();
  assert.equal(run.operations.setPublishHost('wechat','aliyun',fixturePublishAccount), 'ok');
  run.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
  run.choose((await run.operations.topicRound('wechat')).report.reportId, 'topic-1');
  assert.equal(await run.operations.writeChosenDrafts(), true);
  const draftId = run.operations.drafts()[0].directiveId;
  assert.equal(run.choose(run.kernel.departmentReports('owner', 0).at(-1).reportId, 'publish').verdict, 'allow');
  assert.equal(await run.operations.publishApproved(), true);
  const box = () => run.operations.overview().publications[0];
  assert.deepEqual([box().state, box().mediaId, box().uploadedRevision, published[0].article.updateMediaId],
    ['published', 'box-1', 0, undefined], 'the first push creates the draft');

  // 草稿箱 != 发布：他看过之后还能改结构、换标题。
  assert.equal(run.operations.reviseDraft({ draftId, note: '标题改成《一个 PR 一夜评审了五十多轮》，结构按他追问的顺序重排' }), true);
  assert.deepEqual([run.operations.drafts()[0].status, run.operations.drafts()[0].statusNote], ['todo', '等改稿']);
  assert.equal(await run.operations.writeChosenDrafts(), true);
  assert.match(writerPrompts[1], /标题改成《一个 PR 一夜评审了五十多轮》/);
  assert.match(run.kernel.departmentReports('owner', 0).at(-1).summary,
    /《第 2 版标题》改好了.*确认推到草稿箱/);
  assert.equal(box().state, 'waiting', 'the new version comes back as an upload decision, not a permanent block');


  const publish=async()=>{
    assert.equal(run.choose(run.kernel.departmentReports('owner',0).at(-1).reportId,'publish').verdict,'allow');
    assert.equal(await run.operations.publishApproved(),true);
  };
  await publish();
  assert.match(run.kernel.departmentReports('owner',0).at(-1).summary,/40007/);
  assert.equal(box().mediaId,'box-1');
  assert.equal(published.length,2);
  assert.equal(run.operations.reviseDraft({draftId,note:'调整标题'}),true);
  await run.operations.writeChosenDrafts();
  await publish();
  assert.equal(published[2].article.updateMediaId,'box-1');
  assert.equal(box().mediaId,'box-2');
  assert.equal(box().state,'published');
});

test('a draft already in the draft box can be revised, and the next push replaces that draft', async t => {
  const published = [];
  let upload = { mediaId: 'box-1', images: 2 };
  const writerPrompts = [];
  let writeCalls = 0;
  const run = await setup(t, { runWriter: async (_agent, directory, prompt) => {
    writerPrompts.push(prompt); writeCalls++;
    await writeFile(join(directory, 'final.md'), '# 第 ' + writeCalls + ' 版正文');
    await writeFile(join(directory, 'final.wx.html'), '<p>第 ' + writeCalls + ' 版正文</p>');
    return '{"title":"第 ' + writeCalls + ' 版标题"}';
  }, runPublish: async (host, directory, article) => { published.push({ host, article }); return upload; } });
  run.storage.db.prepare("INSERT INTO hosts(owner_id,alias,label,note,added_at) VALUES ('owner','aliyun','阿里云','',1)").run();
  assert.equal(run.operations.setPublishHost('wechat','aliyun',fixturePublishAccount), 'ok');
  run.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
  run.choose((await run.operations.topicRound('wechat')).report.reportId, 'topic-1');
  assert.equal(await run.operations.writeChosenDrafts(), true);
  const draftId = run.operations.drafts()[0].directiveId;
  assert.equal(run.choose(run.kernel.departmentReports('owner', 0).at(-1).reportId, 'publish').verdict, 'allow');
  assert.equal(await run.operations.publishApproved(), true);
  const box = () => run.operations.overview().publications[0];
  assert.deepEqual([box().state, box().mediaId, box().uploadedRevision, published[0].article.updateMediaId],
    ['published', 'box-1', 0, undefined], 'the first push creates the draft');

  // 草稿箱 != 发布：他看过之后还能改结构、换标题。
  assert.equal(run.operations.reviseDraft({ draftId, note: '标题改成《一个 PR 一夜评审了五十多轮》，结构按他追问的顺序重排' }), true);
  assert.deepEqual([run.operations.drafts()[0].status, run.operations.drafts()[0].statusNote], ['todo', '等改稿']);
  assert.equal(await run.operations.writeChosenDrafts(), true);
  assert.match(writerPrompts[1], /标题改成《一个 PR 一夜评审了五十多轮》/);
  assert.match(run.kernel.departmentReports('owner', 0).at(-1).summary,
    /《第 2 版标题》改好了.*确认推到草稿箱/);
  assert.equal(box().state, 'waiting', 'the new version comes back as an upload decision, not a permanent block');

  upload = { mediaId: 'box-1', images: 2, updated: true };
  assert.equal(run.choose(run.kernel.departmentReports('owner', 0).at(-1).reportId, 'publish').verdict, 'allow');
  assert.equal(await run.operations.publishApproved(), true);
  assert.equal(published[1].article.updateMediaId, 'box-1', 'the same draft is updated, not a second one added');
  const receipt = run.kernel.departmentReports('owner', 0).at(-1);
  assert.equal(receipt.kind, 'result');
  assert.match(receipt.summary, /《第 2 版标题》第 2 版已推到公众号草稿箱（经 阿里云，上传 2 张图片，覆盖了草稿箱里第 1 版）/);
  assert.deepEqual([box().state, box().mediaId, box().uploadedRevision, box().replacedRevision],
    ['published', 'box-1', 1, 0]);

  // A third round keeps working, and says so when the old draft is gone instead of claiming to have covered it.
  upload = { mediaId: 'box-2', images: 1, updated: false };
  assert.equal(run.operations.reviseDraft({ draftId, note:'按我提供的反馈更新这版。' }), true);
  assert.equal(await run.operations.writeChosenDrafts(), true);
  assert.equal(run.choose(run.kernel.departmentReports('owner', 0).at(-1).reportId, 'publish').verdict, 'allow');
  assert.equal(await run.operations.publishApproved(), true);
  assert.equal(published[2].article.updateMediaId, 'box-1');
  assert.match(run.kernel.departmentReports('owner', 0).at(-1).summary,
    /《第 3 版标题》第 3 版已推到公众号草稿箱（经 阿里云，上传 1 张图片，公众号未识别原草稿 ID，这次新建了一条）/);
  assert.deepEqual([box().mediaId, box().uploadedRevision, box().replacedRevision], ['box-2', 2, null]);

  assert.equal(run.operations.reviseDraft({ draftId, note:'按我提供的反馈更新这版。' }), true);
  assert.equal(await run.operations.writeChosenDrafts(), true);
  assert.equal(run.choose(run.kernel.departmentReports('owner', 0).at(-1).reportId, 'hold').verdict, 'allow');
  assert.equal(await run.operations.publishApproved(), true);
  assert.deepEqual([box().state, box().mediaId, box().uploadedRevision], ['held', 'box-2', 2]);
  assert.equal(run.operations.reviseDraft({ draftId, note:'按我提供的反馈更新这版。' }), true);
  assert.equal(await run.operations.writeChosenDrafts(), true);
  upload = { mediaId: 'box-2', images: 1, updated: true };
  assert.equal(run.choose(run.kernel.departmentReports('owner', 0).at(-1).reportId, 'publish').verdict, 'allow');
  assert.equal(await run.operations.publishApproved(), true);
  assert.equal(published[3].article.updateMediaId, 'box-2', 'holding a revision keeps the earlier upload target');
});

test('a draft that already went out to readers, is uploading or is still being worked on is not revised', async t => {
  let drafts = 0;
  let uploads = 0;
  const run = await setup(t, { runWriter: async (_agent, directory) => {
    await writeFile(join(directory, 'final.md'), '# 正文 ' + ++drafts);
    await writeFile(join(directory, 'final.wx.html'), '<p>正文 ' + drafts + '</p>');
    return '{"title":"稿件"}';
  }, runPublish: async () => { uploads++; return { mediaId: 'box-1', images: 0 }; } });
  run.storage.db.prepare("INSERT INTO hosts(owner_id,alias,label,note,added_at) VALUES ('owner','aliyun','阿里云','',1)").run();
  run.operations.setPublishHost('wechat','aliyun',fixturePublishAccount);
  run.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
  run.choose((await run.operations.topicRound('wechat')).report.reportId, 'topic-1');
  assert.equal(await run.operations.writeChosenDrafts(), true);
  const draftId = run.operations.drafts()[0].directiveId;

  // Still writing or reviewing: the job has not come back to him yet.
  run.storage.db.prepare("UPDATE operations_draft_jobs SET state='running'").run();
  assert.equal(run.operations.reviseDraft({ draftId, note: '改一下' }), false, 'a draft in the writer is not opened');
  run.storage.db.prepare("UPDATE operations_draft_jobs SET state='complete'").run();

  assert.equal(run.choose(run.kernel.departmentReports('owner', 0).at(-1).reportId, 'publish').verdict, 'allow');
  assert.equal(await run.operations.publishApproved(), true);
  run.storage.db.prepare("UPDATE operations_publications SET state='publishing'").run();
  assert.equal(run.operations.reviseDraft({ draftId, note: '改一下' }), false, 'an upload in flight is not revised');

  // Mass-sent: the public article is on record, so this one is finished and stays finished.
  run.storage.db.prepare("UPDATE operations_publications SET state='published'").run();
  run.clock.value += 3_600_000;
  const subject = { projectId: 'wechat', draftId, accountId: fixturePublishAccount, articleId: '123_1' };
  assert.equal(run.operations.followup.link({ ...subject, publishedAt: run.clock.value, cohort: 'news',
    evidence: manualEvidence(subject, run.clock.value, 'box-1') }), true);
  assert.equal(run.operations.reviseDraft({ draftId, note: '改一下' }), false, 'a published article cannot be rewritten');
  assert.equal(await run.operations.publishApproved(), false);
  assert.equal(uploads, 1, 'recording publication still does not upload again');
});

test('the secretary gets the exact review quoted by the current draft decision after a revision', async t => {
  let revision = 0;
  const verdicts = [];
  const run = await setupWithOwnerReview(t, { runWriter: async (_agent, directory) => {
    await writeFile(join(directory, 'final.md'), '# 第 ' + ++revision + ' 版正文');
    return '{"title":"受控稿件"}';
  }, runReviewer: async (_agent, prompt) => {
    const frozen = reviewPackage(prompt);
    const finding = revision === 1 ? '旧版结论：还没有手机导航。' : '新版结论：把五个并列项拆成列表。';
    verdicts.push({ digest: frozen.packageDigest, finding });
    return reviewResult(frozen, finding + '\n' + reviewMarkdown(frozen));
  } });
  const secretaryPrompts = [];
  const secretaryWorkspace = join(run.root, 'secretary');
  const secretary = new SecretaryAgent(run.storage.db, run.kernel, 'owner', {
    now: () => run.clock.value, workspace: secretaryWorkspace, operations: run.operations,
    agent: () => ({ kind: 'codex', bin: '/fixture/secretary' }),
    turn: async ({ prompt }) => { secretaryPrompts.push(prompt); return { text: '已按当前审稿材料转达。', sessionId: 'fixture-secretary' }; },
  });
  run.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
  const topic = (await run.operations.topicRound('wechat')).report;
  assert.equal(run.choose(topic.reportId, 'topic-1').verdict, 'allow');
  assert.equal(await secretary.speakNext(), true);
  assert.equal(await secretary.answerNext(), true);

  run.clock.value = at('2026-11-26T06:01:00Z');
  assert.equal(await run.operations.writeChosenDrafts(), true);
  const draftId = run.operations.drafts()[0].directiveId;
  const original = run.operations.overview().publications[0];
  assert.equal(await secretary.speakNext(), true, 'the old review is queued for a secretary turn');

  run.clock.value = at('2026-11-26T07:44:00Z');
  assert.equal(run.operations.reviseDraft({ draftId }), true);
  assert.equal(await run.operations.writeChosenDrafts(), true);
  assert.equal(await secretary.answerNext(), true, 'the outdated queued review is consumed');
  assert.equal(secretaryPrompts.length, 1, 'superseded material never reaches the model');
  assert.equal(await secretary.speakNext(), true);
  assert.equal(await secretary.answerNext(), true);
  assert.match(secretaryPrompts.at(-1), /改好了，没有再审稿/);
  assert.doesNotMatch(secretaryPrompts.at(-1), /旧版结论/);

  run.clock.value = at('2026-11-26T08:09:00Z');
  const request = await run.operations.requestReview({ draftId });
  assert.equal(request.status, 'queued');
  assert.equal(await run.operations.writeChosenDrafts(), true);
  assert.equal(verdicts.length, 2);
  assert.notEqual(verdicts[0].digest, verdicts[1].digest);
  const reports = run.kernel.departmentReports('owner', 0);
  assert.equal(reports.find(report => report.reportId === original.reportId).state, 'superseded');
  assert.ok(reports.at(-1).evidenceRefs.includes(request.reviewId));
  assert.equal(await secretary.speakNext(), true);
  assert.equal(await secretary.answerNext(), true);
  const prompt = secretaryPrompts.at(-1);
  assert.ok(prompt.includes(request.reviewId));
  assert.ok(prompt.includes(verdicts[1].digest));
  assert.ok(prompt.includes(verdicts[1].finding));
  assert.ok(!prompt.includes(verdicts[0].finding));
  const context = await readFile(join(secretaryWorkspace, 'context', 'reports.md'), 'utf8');
  assert.ok(context.includes(verdicts[1].finding));
  assert.ok(!context.includes(verdicts[0].finding));
});

test('a revised draft whose hand-off to the Owner fails waits and retries without rewriting or reviewing it', async t => {
  let reviewCalls = 0;
  const run = await setupWithOwnerReview(t, { runReviewer: async (_agent, prompt) => { reviewCalls++; return reviewResult(reviewPackage(prompt)); } });
  run.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
  run.choose((await run.operations.topicRound('wechat')).report.reportId, 'topic-1');
  await run.operations.writeChosenDrafts();
  const draftId = run.operations.overview().drafts[0].directiveId;
  assert.equal(run.operations.reviseDraft({ draftId, note: '收紧开头' }), true);
  run.storage.db.exec(`CREATE TRIGGER fail_revision_report BEFORE INSERT ON department_reports
    WHEN NEW.fact_key LIKE 'wechat-draft-%-1' BEGIN SELECT RAISE(ABORT,'revision report unavailable'); END`);
  assert.equal(await run.operations.writeChosenDrafts(), true);
  const waiting = run.operations.overview().jobs[0];
  assert.deepEqual([waiting.stage, waiting.state, waiting.reason, waiting.revision], ['review', 'waiting', 'revision_finalization', 1]);
  assert.equal(run.operations.overview().drafts[0].state, 'written', 'the finished revision is kept, not marked as a failed writer');
  assert.deepEqual([run.writes.length, reviewCalls], [2, 1]);
  run.storage.db.exec('DROP TRIGGER fail_revision_report');
  assert.equal(await run.operations.writeChosenDrafts(), false, 'it waits before retrying');
  run.clock.value = waiting.retryAt;
  assert.equal(await run.operations.writeChosenDrafts(), true);
  assert.deepEqual([run.writes.length, reviewCalls], [2, 1], 'the retry only hands the draft over');
  assert.match(run.kernel.departmentReports('owner', 0).at(-1).summary, /按你的意思改好了，没有再审稿/);
  assert.deepEqual([run.operations.overview().jobs[0].state, run.operations.overview().jobs[0].reason], ['complete', 'revised']);

  // A blocked hand-off retried explicitly still goes back to the Owner instead of a second review.
  assert.equal(run.operations.reviseDraft({ draftId }), true);
  await run.operations.writeChosenDrafts();
  run.storage.db.exec("UPDATE operations_draft_jobs SET stage='review',state='blocked',reason='改好的稿件无法冻结给你确认：test'");
  assert.equal(run.operations.retryDraft(draftId), true);
  assert.equal(run.operations.overview().jobs[0].reason, 'revision_finalization');
  assert.equal(await run.operations.writeChosenDrafts(), true);
  assert.deepEqual([run.writes.length, reviewCalls], [3, 1]);
  assert.equal(run.operations.overview().jobs[0].state, 'complete');
});

test('a long review report is kept whole while the Owner summary stays short', async t => {
  const report = '## 审稿报告\n\n' + '需要收紧。'.repeat(20_000);
  const run = await setupWithOwnerReview(t, { runReviewer: async (_agent, prompt) => reviewResult(reviewPackage(prompt),report) });
  run.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
  run.choose((await run.operations.topicRound('wechat')).report.reportId, 'topic-1');
  assert.equal(await run.operations.writeChosenDrafts(), true);
  assert.equal(run.operations.overview().contentReviews[0].result.report, report.trim());
  assert.ok(run.kernel.departmentReports('owner', 0).at(-1).summary.length <= 1000);
  assert.equal(run.operations.overview().jobs[0].state, 'complete');
  assert.equal(await run.operations.writeChosenDrafts(), false);
});

test('an explicit retry recovers a written draft stranded by an older review-report failure without rewriting it', async t => {
  let reviewCalls = 0;
  const run = await setupWithOwnerReview(t, { runReviewer: async (_agent, prompt) => { reviewCalls++; return reviewResult(reviewPackage(prompt)); } });
  run.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
  run.choose((await run.operations.topicRound('wechat')).report.reportId, 'topic-1');
  await run.operations.writeChosenDrafts();
  const draft = run.operations.overview().drafts[0];
  run.storage.db.exec(`UPDATE operations_draft_jobs SET state='blocked',reason='review_failed';
    UPDATE content_reviews SET state='unknown',result_json='{"reason":"review_failed"}'`);
  assert.equal(await run.operations.writeChosenDrafts(), false);
  assert.equal(run.operations.retryDraft(draft.directiveId), true);
  assert.deepEqual([run.operations.overview().jobs[0].stage, run.operations.overview().jobs[0].revision], ['review', 0]);
  assert.equal(await run.operations.writeChosenDrafts(), true);
  assert.deepEqual([run.writes.length, reviewCalls], [1, 2]);
  assert.equal(run.operations.overview().drafts[0].directory, draft.directory);
  assert.equal(run.operations.overview().jobs[0].state, 'complete');
  assert.equal(run.operations.retryDraft(draft.directiveId), false);
});

test('a pending layout-bound review handoff across upgrade never repeats the reviewer', async t => {
  for (const mode of ['layout regenerated', 'source changed']) await t.test(mode, async t => {
    let reviewerCalls = 0;
    const run = await setupWithOwnerReview(t, { runReviewer: async (_agent, prompt) => {
      reviewerCalls++;
      return reviewResult(reviewPackage(prompt));
    } });
    run.storage.db.exec(`CREATE TRIGGER upgrade_fail_review_report BEFORE INSERT ON department_reports
      WHEN NEW.fact_key LIKE 'wechat-draft-%' BEGIN SELECT RAISE(ABORT,'review report unavailable'); END`);
    const { draftId } = run.operations.startDraftFromLinks({ projectId:'wechat', urls:['https://example.com/source'] });
    assert.equal(await run.operations.writeChosenDrafts(), true);
    const db = run.storage.db;
    const saved = db.prepare('SELECT review_id, snapshot_json, result_json FROM content_reviews WHERE draft_id=?').get(draftId);
    const snapshot = JSON.parse(saved.snapshot_json);
    const result = JSON.parse(saved.result_json);
    const layout = join(snapshot.access.root, 'final.wx.html');
    const legacy = { ...snapshot, html:{ path:'final.wx.html', absolutePath:layout, size:8, mtimeMs:0, digest:'b'.repeat(64) },
      uploadDigest:'c'.repeat(64), packageDigest:'a'.repeat(64) };
    const preserved = { ...result, packageDigest:legacy.packageDigest };
    db.prepare('UPDATE content_reviews SET package_digest=?, upload_digest=?, snapshot_json=?, result_json=? WHERE review_id=?')
      .run(legacy.packageDigest,legacy.uploadDigest,JSON.stringify(legacy),JSON.stringify(preserved),saved.review_id);
    const waiting = run.operations.overview().jobs[0];
    assert.equal(waiting.reason, 'review_finalization');
    const storage = run.storage;
    const operations = new Operations(storage.db, run.kernel, 'owner', run.config);
    await writeFile(layout, '<p>A regenerated layout</p>');
    if (mode === 'source changed') await writeFile(snapshot.sources[0].absolutePath, 'A different reviewed source');
    db.exec('DROP TRIGGER upgrade_fail_review_report');
    run.clock.value = waiting.retryAt;
    assert.equal(await operations.writeChosenDrafts(), true);
    assert.equal(reviewerCalls, 1, 'local finalization cannot start a new reviewer');
    assert.equal(operations.overview().contentReviews.length, 1);
    assert.deepEqual(operations.overview().contentReviews[0].result, preserved, 'the original receipt digest was not rewritten');
    assert.equal(operations.overview().jobs[0].state, mode === 'source changed' ? 'blocked' : 'complete');
    const last = run.kernel.departmentReports('owner', 0).at(-1);
    if (mode === 'source changed') {
      assert.match(last.summary, /原记录已保留，未自动重审或上传/);
      assert.ok(operations.overview().publications.every(item=>item.state==='held'));
      assert.equal(await operations.publishApproved(),false);
    } else {
      assert.match(last.summary, /审完了/);
      assert.ok(last.decision.options.some(option => option.id === 'publish'));
    }
    assert.equal(await operations.writeChosenDrafts(), false);
  });
});

test('an explicit review queued for a layout-bound package blocks on upgrade until the owner selects a version', async t => {
  let reviewerCalls = 0;
  const run = await setupWithOwnerReview(t, { runReviewer: async (_agent, prompt) => {
    reviewerCalls++;
    return reviewResult(reviewPackage(prompt));
  } });
  const { draftId } = run.operations.startDraftFromLinks({ projectId:'wechat', urls:['https://example.com/source'] });
  assert.equal(await run.operations.writeChosenDrafts(), true);
  const request = await run.operations.requestReview({ draftId, operationId:'legacy-explicit-review-operation' });
  assert.equal(request.status, 'queued');
  const db = run.storage.db;
  const snapshot = JSON.parse(db.prepare('SELECT snapshot_json FROM content_reviews WHERE review_id=?').get(request.reviewId).snapshot_json);
  const legacy = { ...snapshot, html:{ path:'final.wx.html', absolutePath:join(snapshot.access.root, 'final.wx.html'),
    size:8, mtimeMs:0, digest:'b'.repeat(64) }, uploadDigest:'c'.repeat(64), packageDigest:'a'.repeat(64) };
  db.prepare('UPDATE content_reviews SET package_digest=?, upload_digest=?, snapshot_json=? WHERE review_id=?')
    .run(legacy.packageDigest,legacy.uploadDigest,JSON.stringify(legacy),request.reviewId);
  assert.equal(await run.operations.writeChosenDrafts(), true);
  assert.equal(reviewerCalls, 1);
  assert.equal(run.operations.overview().jobs[0].state, 'blocked');
  assert.match(run.operations.overview().jobs[0].reason, /未启动审稿/);
  assert.equal(JSON.parse(db.prepare('SELECT result_json FROM content_reviews WHERE review_id=?').get(request.reviewId).result_json).reason, 'requested_version_changed');
  assert.equal(await run.operations.writeChosenDrafts(), false);
  assert.equal(reviewerCalls, 1);
});

test('a saved review survives failed local reporting without repeating an agent', async t => {
  for (const restart of [false, true]) await t.test(restart ? 'disk restart' : 'same process', async t => {
    let writeCalls = 0, reviewCalls = 0;
    const run = await setupWithOwnerReview(t, { disk: true, runWriter: async (_agent, directory) => {
      writeCalls++;
      await writeFile(join(directory, 'final.md'), '受控正文');
      await writeFile(join(directory, 'final.wx.html'), '<p>受控正文</p>');
      return '{"title":"受控稿件"}';
    }, runReviewer: async (_agent, prompt) => {
      reviewCalls++;
      return reviewResult(reviewPackage(prompt));
    } });
    run.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
    run.choose((await run.operations.topicRound('wechat')).report.reportId, 'topic-1');
    const reportsBefore = run.kernel.departmentReports('owner', 0);
    run.storage.db.exec(`CREATE TRIGGER fail_review_report BEFORE INSERT ON department_reports
      WHEN NEW.fact_key LIKE 'wechat-draft-%' BEGIN SELECT RAISE(ABORT,'review report unavailable'); END`);
    assert.equal(await run.operations.writeChosenDrafts(), true);
    const waiting = run.operations.overview().jobs[0];
    assert.deepEqual([waiting.stage, waiting.state, waiting.revision, waiting.reason], ['review', 'waiting', 0, 'review_finalization']);
    assert.ok(waiting.retryAt > run.clock.value, 'local report failures wait before retrying');
    assert.equal(run.operations.overview().drafts[0].state, 'written');
    assert.equal(run.operations.overview().contentReviews[0].state, 'passed');
    assert.match(run.operations.overview().contentReviews[0].result.report, /第二段可以收紧/);
    assert.ok(run.operations.overview().publications.every(item=>item.state==='held'));
    assert.equal(await run.operations.publishApproved(), false);
    assert.equal(run.kernel.departmentReports('owner',0).filter(r=>r.factKey.startsWith('wechat-draft-')&&r.decision).length,0,'the failed review offer rolls back');
    assert.equal(await run.operations.writeChosenDrafts(), false);
    let storage = run.storage, kernel = run.kernel, operations = run.operations;
    if (restart) {
      storage.close();
      storage = await Storage.open(run.storagePath); t.after(() => storage.close());
      kernel = new Governance(storage, { now: () => run.clock.value });
      operations = new Operations(storage.db, kernel, 'owner', run.config);
    }
    run.config.reviewer = undefined;
    storage.db.exec('DROP TRIGGER fail_review_report');
    assert.equal(await operations.writeChosenDrafts(), false);
    run.clock.value = waiting.retryAt;
    assert.equal(await operations.writeChosenDrafts(), true);
    assert.deepEqual([writeCalls, reviewCalls], [1, 1], 'only local finalization resumes, even without an available reviewer');
    const finished = operations.overview().jobs[0];
    assert.deepEqual([finished.stage, finished.state, finished.revision], ['review', 'complete', 0]);
    assert.equal(operations.overview().contentReviews.length, 1);
    assert.equal(operations.overview().publications.length, 1);
    assert.equal(kernel.departmentReports('owner',0).filter(r=>r.factKey.startsWith('wechat-draft-')&&r.decision&&r.state==='open').length,1);
  });
});

test('pausing during the writer defers the owner handoff until continue', async t => {
  let writeCalls = 0;
  const run = await setup(t, { runWriter: async (_agent, directory) => {
    writeCalls++;
    await writeFile(join(directory, 'final.md'), '已写完的正文');
    assert.equal(run.command('RecordProjectDirective', { kind: 'pause', payload: {} }).verdict, 'allow');
    return '{"title":"暂停时完成的稿件"}';
  } });
  run.storage.db.exec("UPDATE projects SET state='active'");
  run.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
  run.choose((await run.operations.topicRound('wechat')).report.reportId, 'topic-1');
  assert.equal(await run.operations.writeChosenDrafts(), true);
  const job = run.operations.overview().jobs[0];
  assert.deepEqual([job.stage, job.state], ['review', 'pending']);
  assert.equal(run.operations.overview().drafts[0].state, 'written');
  assert.equal(run.operations.overview().contentReviews.length, 0);
  assert.equal(await run.operations.writeChosenDrafts(), false);
  assert.equal(run.command('RecordProjectDirective', { kind: 'continue', payload: {} }).verdict, 'allow');
  assert.equal(await run.operations.writeChosenDrafts(), true);
  assert.deepEqual([writeCalls, run.reviews.length], [1, 0]);
  assert.equal(run.operations.overview().jobs[0].reason,'owner_draft_ready');
  assert.equal(run.operations.overview().jobs[0].state, 'complete');
});

test('pausing during asynchronous writer or reviewer admission resumes only the unstarted stage', async t => {
  for (const stage of ['write', 'review']) await t.test(stage, async t => {
    let armed = false;
    const run = await setup(t, { checkQuota: async kind => {
      if (armed && kind === (stage === 'write' ? 'claude' : 'codex')) {
        armed = false;
        await Promise.resolve();
        assert.equal(run.command('RecordProjectDirective', { kind: 'pause', payload: {} }).verdict, 'allow');
      }
    } });
    run.storage.db.exec("UPDATE projects SET state='active'");
    run.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
    run.choose((await run.operations.topicRound('wechat')).report.reportId, 'topic-1');
    if (stage === 'review') {
      assert.equal(await run.operations.writeChosenDrafts(),true);
      assert.equal((await run.operations.requestReview({draftId:run.operations.overview().drafts[0].directiveId})).status,'queued');
    }
    armed = true;
    assert.equal(await run.operations.writeChosenDrafts(), true);
    const job = run.operations.overview().jobs[0];
    assert.deepEqual([job.stage, job.state], [stage, 'pending']);
    assert.equal(run.writes.length, stage === 'write' ? 0 : 1);
    assert.equal(run.reviews.length, 0);
    assert.ok(run.operations.overview().contentReviews.every(review => review.state === 'prepared'));
    assert.equal(await run.operations.writeChosenDrafts(), false);
    assert.equal(run.command('RecordProjectDirective', { kind: 'continue', payload: {} }).verdict, 'allow');
    assert.equal(await run.operations.writeChosenDrafts(), true);
    assert.deepEqual([run.writes.length, run.reviews.length], [1, stage === 'review' ? 1 : 0]);
    assert.equal(run.operations.overview().jobs[0].state, 'complete');
  });
});

test('pausing during review preserves its completed receipt for local finalization on continue', async t => {
  let reviewCalls = 0;
  const run = await setup(t, { runReviewer: async (_agent, prompt) => {
    reviewCalls++;
    assert.equal(run.command('RecordProjectDirective', { kind: 'pause', payload: {} }).verdict, 'allow');
    return reviewResult(reviewPackage(prompt));
  } });
  run.storage.db.exec("UPDATE projects SET state='active'");
  run.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
  run.choose((await run.operations.topicRound('wechat')).report.reportId, 'topic-1');
  const reports = () => run.storage.db.prepare('SELECT sequence,body FROM department_reports WHERE owner_id=? ORDER BY sequence').all('owner');
  assert.equal(await run.operations.writeChosenDrafts(),true);
  assert.equal((await run.operations.requestReview({draftId:run.operations.overview().drafts[0].directiveId})).status,'queued');
  const reportsBefore = reports();
  assert.equal(await run.operations.writeChosenDrafts(), true);
  assert.deepEqual([run.operations.overview().jobs[0].stage, run.operations.overview().jobs[0].state], ['review', 'pending']);
  assert.equal(run.operations.overview().contentReviews[0].state, 'passed');
  assert.deepEqual(reports(), reportsBefore, 'pausing preserves existing reports and defers the review report');
  assert.equal(await run.operations.writeChosenDrafts(), false);
  run.config.reviewer = undefined;
  assert.equal(run.command('RecordProjectDirective', { kind: 'continue', payload: {} }).verdict, 'allow');
  assert.equal(await run.operations.writeChosenDrafts(), true);
  assert.deepEqual([run.writes.length, reviewCalls], [1, 1]);
  assert.equal(run.operations.overview().jobs[0].state, 'complete');
});

test('edits during review and interrupted reviews cannot reuse an old report or restart the writer', async t => {
  let directory;
  const changed = await setupWithOwnerReview(t, {runWriter:async (_agent,dir) => {directory=dir;await writeFile(join(dir,'final.md'),'before');return '{"title":"稿件"}';},
    runReviewer:async (_agent,prompt) => {
      const result = reviewResult(reviewPackage(prompt)); await writeFile(join(directory,'final.md'),'changed during review'); return result;
    }});
  changed.operations.pushSignals({signals:[signal('1','2026-11-25T01:00:00Z')]});
  changed.choose((await changed.operations.topicRound('wechat')).report.reportId,'topic-1');
  await changed.operations.writeChosenDrafts();
  assert.equal(changed.operations.overview().contentReviews[0].result.reason,'draft_changed_during_review');
  assert.equal(changed.operations.overview().jobs[0].state,'blocked');

  const run = await setupWithOwnerReview(t);
  run.operations.pushSignals({signals:[signal('1','2026-11-25T01:00:00Z')]});
  run.choose((await run.operations.topicRound('wechat')).report.reportId,'topic-1');
  await run.operations.writeChosenDrafts();
  const draftId = run.operations.overview().drafts[0].directiveId;
  run.storage.db.prepare("UPDATE content_reviews SET state='running'").run();
  run.storage.db.prepare("UPDATE operations_draft_jobs SET state='running'").run();
  const restored = new Operations(run.storage.db,run.kernel,'owner',run.config);
  assert.equal(restored.overview().jobs[0].state,'blocked');
  assert.equal(restored.overview().contentReviews[0].state,'unknown');
  assert.equal(await restored.writeChosenDrafts(),false,'a restart is not proof an old review stopped');
  assert.equal(restored.overview().drafts.find(item => item.directiveId === draftId) !== undefined,true);
  assert.equal(run.writes.length,1);
  assert.equal(run.reviews.length,1);
});

test('calendar measurement windows and publication evidence distinguish a draft upload from a public article', async t => {
  const run = await setup(t, {runWriter:async (_agent,dir) => {
    await writeFile(join(dir,'final.md'),'正文'); await writeFile(join(dir,'final.wx.html'),'<p>正文</p>'); return '{"title":"稿件"}';
  },runPublish:async () => ({mediaId:'uploaded-media',images:0})});
  const {operations,storage,clock,choose,kernel} = run;
  storage.db.prepare("INSERT INTO hosts(owner_id,alias,label,note,added_at) VALUES ('owner','host','host','',1)").run();
  operations.setPublishHost('wechat','host',fixturePublishAccount);
  operations.pushSignals({signals:[signal('1','2026-11-25T01:00:00Z')]});
  choose((await operations.topicRound('wechat')).report.reportId,'topic-1');
  await operations.writeChosenDrafts();
  choose(kernel.departmentReports('owner',0).at(-1).reportId,'publish');
  await operations.publishApproved();
  const upload = operations.overview().publications[0];
  assert.equal(upload.phase,'draft_uploaded');
  assert.equal(upload.publicArticle,null);
  clock.value = at('2026-11-26T02:15:00Z');
  const subject = {projectId:'wechat',draftId:upload.draftId,accountId:fixturePublishAccount,articleId:'123_1'};
  const request = {...subject,publishedAt:clock.value,cohort:'news',evidence:manualEvidence(subject,clock.value,'uploaded-media')};
  assert.equal(operations.followup.link({...request,evidence:manualEvidence(subject,clock.value,'wrong-media')}),false);
  assert.throws(() => operations.followup.link({...subject,publishedAt:clock.value,cohort:'news'}));
  assert.equal(operations.followup.link(request),true);
  assert.equal(operations.followup.link(request),true);
  assert.equal(operations.overview().publications[0].phase,'public_published');
  assert.equal(operations.overview().publications[0].publicArticle.evidenceAssurance,'owner_attested');
  const windows = operations.followup.reviews().sort((a,b)=>a.dueAt-b.dueAt);
  assert.deepEqual(windows.map(w=>[w.windowKind,w.periodDays,w.hours]),[['calendar',1,24],['calendar',3,72],['calendar',7,168]]);
  assert.equal(windows[0].dueAt,at('2026-11-26T16:00:00Z'));
  assert.equal(windows[0].statDate,'2026-11-26');
  assert.match(windows[0].windowLabel,/自然日/);
  assert.equal(windows[0].dueAt-clock.value,13.75*3600000,'this is explicitly a calendar boundary, not an elapsed 24-hour measurement');
  assert.equal(windows.some(w=>w.hours===6),false);
  storage.db.prepare("UPDATE projects SET state='active' WHERE id='wechat'").run();
  storage.db.prepare("INSERT INTO wechat_article_read_grants VALUES ('owner','wechat','wx0000000000000001',1,NULL)").run();
  clock.value=windows[0].dueAt;
  const reader = {accountId:fixturePublishAccount,read:async date => {
    assert.equal(date,'2026-11-26');
    return {status:'observed',sourceDigest:'b'.repeat(64),snapshot:{endpoint:'datacube/getarticletotaldetail',freshness:'current',
      articles:[{articleId:'123_1',title:'稿件',publicUrl:null,days:[{on:'2026-11-26',readUsers:0}]}]}};
  }};
  assert.equal(await operations.followup.due(reader),true);
  const measured = operations.followup.reviews().find(w=>w.periodDays===1);
  assert.deepEqual([measured.state,measured.reads,measured.evidence],['observed',0,'b'.repeat(64)]);
});

test('external publication evidence must resolve a stored observation with matching identities', async t => {
  const {operations,storage,clock} = await setup(t);
  const publishedAt = clock.value-86400000;
  storage.db.prepare("INSERT INTO draft_approvals VALUES ('owner','approved','digest','host')").run();
  storage.db.prepare("INSERT INTO operations_publications(owner_id,draft_id,project_id,report_id,state,host,media_id,created_at,finished_at,detail,attempts) VALUES ('owner','draft','wechat','approved','published','host','media',1,1,'uploaded',0)").run();
  const subject = {projectId:'wechat',draftId:'draft',accountId:'demo',articleId:'123_1'};
  const request = {...subject,publishedAt,cohort:'news',evidence:{kind:'external',reference:'wechat-read:99',
    receipt:{accountId:'demo',articleId:'123_1',publishedAt,mediaId:'media'}}};
  assert.equal(operations.followup.link(request),false);
  const snapshot = {endpoint:'datacube/getarticletotaldetail',freshness:'current',articles:[{articleId:'123_1',title:'observed',publicUrl:null,days:[]}]};
  storage.db.prepare("INSERT INTO wechat_article_read_grants VALUES ('owner','wechat','demo',1,NULL)").run();
  storage.db.prepare(`INSERT INTO wechat_article_reads(sequence,owner_id,project_id,account_id,published_on,revision,captured_at,source_digest,snapshot_digest,snapshot)
    VALUES (99,'owner','wechat','demo','2026-11-25',1,?,'source-digest','snapshot-digest',?)`).run(clock.value,JSON.stringify(snapshot));
  assert.equal(operations.followup.link(request),true);
  assert.equal(operations.followup.publication('draft').evidenceAssurance,'source_identity_verified');
  assert.equal(operations.followup.publication('draft').sourceDigest,'source-digest');
  assert.equal(operations.followup.link({...request,articleId:'456_1'}),false);
  storage.db.prepare("INSERT INTO operations_publications(owner_id,draft_id,project_id,report_id,state,host,media_id,created_at,finished_at,detail,attempts) VALUES ('owner','another-draft','wechat','approved','published','host','media',1,1,'uploaded',0)").run();
  assert.equal(operations.followup.link({...request,draftId:'another-draft'}),false);
  assert.equal(storage.db.prepare("SELECT 1 FROM article_publication_evidence WHERE owner_id='owner' AND draft_id='another-draft'").get(),undefined);
});

test('legacy article attestation exposes its immutable identity and preserves elapsed windows and readings on replay', async t => {
  const {operations,storage,clock} = await setup(t);
  const publishedAt = clock.value-4*86400000;
  storage.db.prepare("INSERT INTO draft_approvals VALUES ('owner','approved','digest','host')").run();
  storage.db.prepare("INSERT INTO operations_publications(owner_id,draft_id,project_id,report_id,state,host,media_id,created_at,finished_at,detail,attempts) VALUES ('owner','draft','wechat','approved','published','host','media',1,1,'uploaded',0)").run();
  storage.db.prepare('INSERT INTO article_links VALUES (?,?,?,?,?,?,?,?)')
    .run('owner','wechat','draft','digest','demo','123_1',publishedAt,'legacy-cohort');
  storage.db.prepare("INSERT INTO article_windows VALUES ('owner','draft',6,?,'observed',23,'legacy-source',?,NULL)")
    .run(publishedAt+6*3600000,publishedAt+6*3600000);
  for (const hours of [24,72]) storage.db.prepare("INSERT INTO article_windows VALUES ('owner','draft',?,?,'pending',NULL,NULL,NULL,?)")
    .run(hours,publishedAt+hours*3600000,clock.value);
  const originalLink = storage.db.prepare('SELECT * FROM article_links').all();
  const originalWindows = storage.db.prepare('SELECT * FROM article_windows ORDER BY hours').all();
  const old = operations.followup.publication('draft');
  assert.deepEqual([old.accountId,old.articleId,old.publishedAt,old.cohort,old.windowPolicy,old.legacyAssociation],
    ['demo','123_1',publishedAt,'legacy-cohort','elapsed',true]);
  assert.equal(operations.overview().publications[0].phase,'draft_uploaded');
  const subject = {projectId:'wechat',draftId:'draft',accountId:old.accountId,articleId:old.articleId};
  const request = {...subject,publishedAt:old.publishedAt,cohort:old.cohort,windowPolicy:old.windowPolicy,
    evidence:manualEvidence(subject,publishedAt,'media')};
  assert.equal(operations.followup.link({...request,windowPolicy:'calendar'}),false);
  assert.equal(operations.followup.link(request),true);
  const evidence = storage.db.prepare('SELECT * FROM article_publication_evidence').all();
  clock.value += 86400000;
  assert.equal(operations.followup.link(request),true);
  assert.equal(operations.followup.link({...request,windowPolicy:'calendar'}),false);
  assert.equal(operations.followup.link({...request,cohort:'different-cohort'}),false);
  assert.deepEqual(storage.db.prepare('SELECT * FROM article_links').all(),originalLink);
  assert.deepEqual(storage.db.prepare('SELECT * FROM article_windows ORDER BY hours').all(),originalWindows);
  assert.deepEqual(storage.db.prepare('SELECT * FROM article_publication_evidence').all(),evidence);
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM article_window_specs').get().n,0);
  assert.deepEqual(operations.followup.reviews().map(row=>row.windowKind),['elapsed','elapsed','elapsed']);
  const publication = operations.overview().publications[0];
  assert.equal(publication.phase,'public_published');
  assert.equal(publication.publicArticle.cohort,'legacy-cohort');
  assert.equal(publication.publicArticle.windowPolicy,'elapsed');
  assert.equal(publication.publicArticle.legacyAssociation,false);
});

test('finished engineering work becomes one named editorial draft with frozen source evidence and independent review', async t => {
  const { EngineeringDelivery } = await import('../dist/business/engineering/engineering-delivery.js');
  const { EngineeringPatrol } = await import('../dist/business/engineering/engineering.js');
  const { storage, kernel, root, clock, operations, config, command, writes, reviews } = await setupWithOwnerReview(t,{ disk:true });
  const now = () => clock.value;
  const name = '工程编辑';
  config.agentFor = (step,preferred) => ({ kind:preferred || 'codex', bin:'fixture' });
  const delivery = new EngineeringDelivery(storage.db,kernel,'owner',() => ({ kind:'codex', bin:'fixture' }),
    undefined,async (_agent,_workspace,_prompt,_signal,_record,turn) => { turn.started(); return '实现导出并保留了旧格式。'; },
    now);
  const patrol = new EngineeringPatrol(storage.db,kernel,'owner',{ discover:async () => [], delivery, now });
  assert.equal(command('CreateProject',{ title:'导出项目',workspace:root },'product').verdict,'allow');
  storage.db.exec("UPDATE projects SET state='active'; INSERT INTO project_department(owner_id,project_id,department) VALUES ('owner','wechat','operations')");
  const engineer = delivery.team.save({ name:'小林',department:'engineering',instructions:'',runtime:'codex' });
  const employeeId = delivery.team.save({ name,department:'operations',instructions:'写清楚证据',runtime:'claude' });
  assert.ok(await delivery.setup({ projectId:'product', goal:'修复导出', employeeId:engineer, editorial:{ projectId:'wechat',employeeId } }));
  const reportId = kernel.departmentReports('owner',0).at(-1).reportId;
  assert.equal(command('RecordProjectDirective',{ kind:'choose',sourceReportId:reportId,payload:{ optionId:'continue' } },'product').verdict,'allow');
  assert.ok(patrol.applyAnswers());
  delivery.team.save({ id:employeeId,name,department:'operations',instructions:'只给未来的选题使用',runtime:'dsh' });
  await delivery.next();
  const transfer = { reportId,projectId:'wechat',employeeId };
  // The writer gets the material once the 老板 has looked at the work and closed it.
  assert.equal(operations.handoff(transfer),false,'work waiting for a look is not handed over');
  assert.ok(delivery.close({ reportId }));
  assert.equal(operations.handoff({ ...transfer,employeeId:engineer }),false);
  // Only the durable approved scope connects the departments; the Owner never re-enters the topic.
  assert.ok(await operations.writeChosenDrafts());
  const ticketKey = delivery.overview('product', reportId)[0].ticketKey;
  assert.ok(ticketKey);
  assert.ok(operations.handoff({ ...transfer, reportId: ticketKey }));
  assert.ok(operations.handoff(transfer), 'the original report ID finds the same handoff');
  assert.equal(writes.length,1);
  assert.match(writes[0].prompt,/工程编辑.*写清楚证据/);
  assert.doesNotMatch(writes[0].prompt,/未来的选题/);
  const savedProfile = storage.db.prepare('SELECT employee_snapshot FROM engineering_editorial_handoffs').get().employee_snapshot;
  assert.equal(JSON.parse(savedProfile).instructions,'写清楚证据');
  const evidence = JSON.parse(await readFile(join(writes[0].directory,'sources','engineering.json'),'utf8'));
  assert.equal(evidence.reportId,reportId);
  assert.match(evidence.report,/实现导出并保留了旧格式/);
  assert.equal(reviews[0].sources.some(source => source.path === 'sources/engineering.json'),true);
  const [draft] = delivery.team.overview().drafts;
  assert.equal(draft.employeeId,employeeId);
  assert.equal(draft.runtime,'claude');
  assert.equal(draft.state,'complete');
  assert.equal(await operations.writeChosenDrafts(),false);
});

test('unavailable engineering handoff backs off across restart without blocking later editorial work', async t => {
  const { storage, storagePath, kernel, root, clock, operations, config, command, writes, reviews } = await setupWithOwnerReview(t, { disk:true });
  const now = () => clock.value;
  const engineeringWorkspace = join(root,'engineering-source');
  const olderWorkspace = join(root,'other-editorial');
  await mkdir(engineeringWorkspace);
  await mkdir(olderWorkspace);
  await writeFile(join(engineeringWorkspace,'design.md'), 'engineering evidence');
  config.agentFor = (_step, preferred) => ({ kind:preferred ?? 'codex', bin:'fixture' });
  const delivery = new EngineeringDelivery(storage.db,kernel,'owner',() => ({ kind:'codex', bin:'fixture' }),
    undefined,async (_agent,_workspace,_prompt,_signal,_record,turn) => { turn.started(); return '已核对实现和设计。'; }, now);
  assert.equal(command('CreateProject',{ title:'研发',workspace:engineeringWorkspace },'product').verdict,'allow');
  assert.equal(command('CreateProject',{ title:'另一运营项目',workspace:olderWorkspace },'paused-ops').verdict,'allow');
  storage.db.exec(`UPDATE projects SET state='active';
    INSERT INTO project_department(owner_id,project_id,department) VALUES ('owner','wechat','operations'),('owner','paused-ops','operations')`);
  const engineer = delivery.team.save({ name:'工程员',department:'engineering',instructions:'',runtime:'codex' });
  const editor = delivery.team.save({ name:'责编',department:'operations',instructions:'',runtime:'claude' });
  const closeWork = async (projectId,operationId) => {
    const assigned = await delivery.dispatch({ projectId:'product',goal:'核对设计 '+operationId,
      employeeId:engineer, operationId, session:{mode:'new'}, editorial:{projectId,employeeId:editor} });
    assert.equal(assigned.status,'queued');
    await delivery.next();
    assert.ok(delivery.close({reportId:assigned.reportId}));
    return assigned.reportId;
  };
  const older = await closeWork('paused-ops','older-handoff');
  clock.value += 1_000;
  const newer = await closeWork('wechat','newer-handoff');
  storage.db.prepare("UPDATE projects SET state='paused' WHERE owner_id=? AND id=?").run('owner','paused-ops');

  assert.equal(await operations.writeChosenDrafts(),true);
  assert.equal(writes.length,1,'the later eligible handoff actually writes despite the older blocked target');
  assert.equal(reviews.length,1);
  const accepted = storage.db.prepare('SELECT report_id FROM engineering_editorial_handoffs ORDER BY rowid');
  assert.deepEqual(accepted.all().map(row=>row.report_id),[newer]);
  const [wait] = operations.overview().handoffWaits;
  assert.equal(wait.reportId,older);
  assert.equal(wait.reason,'editorial_project_unavailable');
  assert.ok(wait.retryAt > now());
  assert.equal(await operations.writeChosenDrafts(),false,'a deferred handoff does not keep the scheduler spinning');
  assert.deepEqual(operations.overview().handoffWaits.map(row=>row.retryAt),[wait.retryAt]);

  storage.close();
  const reopened = await Storage.open(storagePath);
  t.after(() => reopened.close());
  const resumed = new Operations(reopened.db,new Governance(reopened,{now}),'owner',config);
  assert.deepEqual(resumed.overview().handoffWaits.map(row=>row.reportId),[older]);
  reopened.db.prepare("UPDATE projects SET state='active' WHERE owner_id=? AND id=?").run('owner','paused-ops');
  assert.equal(await resumed.writeChosenDrafts(),false,'restart and reactivation do not erase the retry fence');
  clock.value = wait.retryAt;
  assert.equal(await resumed.writeChosenDrafts(),true);
  assert.equal(writes.length,2);
  assert.equal(reviews.length,1,'restart hands off the second draft without an independent request');
  assert.deepEqual(resumed.overview().handoffWaits,[]);
  const done = reopened.db.prepare('SELECT report_id FROM engineering_editorial_handoffs ORDER BY rowid').all();
  assert.deepEqual(done.map(row=>row.report_id),[newer,older]);
  assert.equal(await resumed.writeChosenDrafts(),false,'the original accepted handoffs do not replay');
});

test('formatted HTML is never part of the frozen editorial package even with large inline images', async t => {
  const { freezeContent } = await import('../dist/business/editorial/content-review.js');
  const dir = await mkdtemp(join(tmpdir(), 'perpetua-freeze-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const image = Buffer.alloc(300 * 1024, 7).toString('base64');
  const html = `<h1>标题</h1><p>正文</p><img src="data:image/png;base64,${image}"><img src="data:image/jpeg;base64,${image}">`;
  await writeFile(join(dir, 'final.md'), '# 标题\n\n正文');
  await writeFile(join(dir, 'final.wx.html'), html);
  const frozen = await freezeContent(dir, '标题', { title: '标题', angle: '角度', urls: [] });
  assert.equal(frozen.html, null);
  assert.equal(frozen.uploadDigest, null);
  await rm(join(dir, 'final.wx.html'));
  assert.equal((await freezeContent(dir, '标题', { title: '标题', angle: '角度', urls: [] })).packageDigest, frozen.packageDigest);
  // Neither the rendering nor a long real Markdown article prevents a frozen reference.
  await writeFile(join(dir, 'final.md'), 'x'.repeat(300 * 1024));
  assert.equal((await freezeContent(dir, '标题', { title: '标题', angle: '角度', urls: [] })).markdown.size, 300 * 1024);
  await writeFile(join(dir, 'final.md'), 'x'.repeat(2 * 1024 * 1024 + 1));
  assert.equal((await freezeContent(dir, '标题', { title: '标题', angle: '角度', urls: [] })).markdown.size, 2 * 1024 * 1024 + 1);
});

test('content sessions preserve project materials and separate writer and reviewer native context on the same backend', async t => {
  const calls = [];
  const fixture = await setupWithOwnerReview(t, { workspaceRegistry: true,
    runAgent: async (agent, prompt, _signal, _record, turn) => {
      nativeReceipt(agent, turn, 'topics-native'); calls.push({ step: 'topics', cwd: turn.cwd, sessionId: turn.sessionId });
      return topics(promptRefs(prompt));
    },
    runWriter: async (agent, directory, prompt, _signal, _record, turn) => {
      nativeReceipt(agent, turn, 'writer-native'); calls.push({ step: 'writer', cwd: turn.cwd, sessionId: turn.sessionId, prompt, directory });
      await writeFile(join(directory, 'final.md'), '# A bounded article');
      await mkdir(join(directory, 'shots')); await writeFile(join(directory, 'shots', 'source.png'), new Uint8Array([1, 2, 3]));
      return '{"title":"A bounded article"}';
    },
    runReviewer: async (agent, prompt, _signal, _record, turn) => {
      assert.equal(turn.sessionId, null, 'independent review never receives the writer native ID');
      nativeReceipt(agent, turn, 'review-native'); calls.push({ step: 'review', cwd: turn.cwd, sessionId: turn.sessionId });
      return reviewResult(reviewPackage(prompt));
    },
  });
  const { operations, config, command, choose, storage } = fixture;
  config.reviewer = config.writer;
  assert.equal(command('ActivateCharter', { purpose: 'Publish only explicitly selected and independently reviewed articles', reportIntervalMs: 60000 }).verdict, 'allow');
  assert.equal(command('RecordProjectDirective', { kind: 'handover', payload: { department: 'operations' } }).verdict, 'allow');
  operations.pushSignals({ signals: [signal('workspace-1', '2026-11-25T01:00:00Z', { text: 'A supplied excerpt, not a fetched original.' }),
    signal('workspace-2', '2026-11-25T02:00:00Z')] });
  const round = await operations.topicRound('wechat'); assert.equal(round.status, 'recorded');
  assert.equal(round.taskRef, 'topics:wechat:2026-11-26');
  assert.equal(choose(round.report.reportId, 'topic-1').verdict, 'allow');
  assert.equal(await operations.writeChosenDrafts(), true);
  const draft = operations.overview().drafts[0], taskRef = 'draft:' + draft.directiveId;
  const sessions = config.workspaces.sessions({ taskRef });
  assert.equal(sessions.length, 2);
  assert.deepEqual(sessions.map(item => item.nativeSessionId).sort(), ['review-native', 'writer-native']);
  assert.equal(new Set(sessions.map(item => item.employeeId)).size, 2);
  assert.equal(new Set(sessions.map(item => item.backend)).size, 1);
  assert.equal(calls.find(item => item.step === 'writer').cwd, calls.find(item => item.step === 'review').cwd, 'every call of the project starts in its folder');
  assert.equal(calls.find(item => item.step === 'topics').cwd, calls.find(item => item.step === 'writer').cwd);
  const writing = calls.find(item => item.step === 'writer');
  assert.notEqual(writing.cwd, writing.directory); assert.ok(writing.directory.startsWith(writing.cwd + '/'));
  assert.ok(writing.prompt.includes('本篇交付目录：') && writing.prompt.includes(writing.directory), 'the writer is told where its article lives');
  const artifacts = config.workspaces.artifacts({ taskRef });
  assert.ok(artifacts.some(item => item.relativePath.endsWith('/frozen-package.json')));
  assert.ok(artifacts.some(item => item.relativePath.endsWith('/files/shots/source.png')));
  const source = artifacts.find(item => item.relativePath.endsWith('/files/sources/source.md'));
  assert.match(config.workspaces.readArtifact(source.id).content, /受控测试来源/);
  const before = Number(storage.db.prepare('SELECT count(*) AS n FROM department_calls').get().n);
  await operations.topicRound('wechat');
  assert.equal(calls.filter(item => item.step === 'topics').length, 1, 'a replay reads the saved topic output');
  assert.equal(Number(storage.db.prepare('SELECT count(*) AS n FROM department_calls').get().n), before, 'a replay is not a new billable call');
  assert.equal(await operations.writeChosenDrafts(), false);
});

test('an unknown writer keeps its materials and native reference and cannot be retried as another draft or review', async t => {
  let writes = 0, reviews = 0, writerTurn;
  const { operations, config, command, choose, clock } = await setup(t, { workspaceRegistry: true,
    runWriter: async (agent, directory, _prompt, _signal, _record, turn) => {
      writes++; writerTurn = turn; nativeReceipt(agent, turn, 'uncertain-writer');
      await writeFile(join(directory, 'final.md'), '# The partial file is not an exit receipt');
      return undefined;
    },
    runReviewer: async () => { reviews++; throw new Error('must not review a possibly live writer'); },
  });
  assert.equal(command('ActivateCharter', { purpose: 'Bounded writing with retained unknown results', reportIntervalMs: 60000 }).verdict, 'allow');
  operations.pushSignals({ signals: [signal('unknown-1', '2026-11-25T01:00:00Z'), signal('unknown-2', '2026-11-25T02:00:00Z')] });
  const round = await operations.topicRound('wechat'); assert.equal(round.status, 'recorded');
  choose(round.report.reportId, 'topic-1'); await operations.writeChosenDrafts();
  const draft = operations.overview().drafts[0], taskRef = 'draft:' + draft.directiveId;
  assert.match(writerTurn.workspaceTitle, /^内容创作部·/, 'the DSH app shows the department as its own workspace');
  assert.match(writerTurn.title, /^写稿：/);
  assert.equal(operations.retryDraft(draft.directiveId), false);
  assert.equal((await operations.requestReview({ draftId: draft.directiveId })).reason, 'draft_execution_requires_reconciliation');
  assert.equal(await operations.writeChosenDrafts(), false); assert.equal(writes, 1); assert.equal(reviews, 0);
  assert.match(await readFile(join(draft.directory, 'final.md'), 'utf8'), /partial file/);
  const session = config.workspaces.sessions({ taskRef })[0];
  assert.equal(session.nativeSessionId, 'uncertain-writer'); assert.equal(session.state, 'unknown');
  assert.ok(config.workspaces.artifacts({ taskRef }).some(item => item.relativePath.endsWith('/files/final.md')));
  assert.equal(operations.overview().drafts[0].state, 'failed');
  await writeFile(join(draft.directory, 'final.wx.html'), '<p>laid out after final.md</p>');
  const early = await operations.draftTurnsStopped(draft.directiveId);
  assert.equal(early.stopped, false, 'a writer turn of a moment ago may still run');
  assert.match(early.why, /等待时间不能证明它已停止/);
  clock.value += 91 * 60_000;
  assert.equal((await operations.draftTurnsStopped(draft.directiveId)).stopped,false,'elapsed time is not a native exit receipt');
  assert.equal(operations.retryDraft(draft.directiveId,true,'Owner verified exact local test process has exited'),true);
  assert.notEqual(config.workspaces.sessions({ taskRef })[0].state, 'unknown');
  const checked = operations.overview().drafts[0];
  assert.equal(checked.state, 'written'); assert.equal(checked.detail, 'The partial file is not an exit receipt');
  assert.equal(writes, 1, 'the article already in the folder goes to review instead of being written again');
});

test('a DSH writer turn still running past any writer turn is stopped by the department, then picked up', async t => {
  let running = true; const stops = [];
  const { operations, config, command, choose, clock } = await setup(t, { workspaceRegistry: true,
    writer: { kind: 'dsh', bin: '/fixture/dsh' },
    dshTurnRunning: async () => running, dshStop: async id => { stops.push(id); return true; },
    runWriter: async (agent, directory, _prompt, _signal, _record, turn) => {
      nativeReceipt(agent, turn, 'stuck-dsh-writer');
      await writeFile(join(directory, 'final.md'), '# Written in DSH');
      return undefined;
    },
  });
  assert.equal(command('ActivateCharter', { purpose: 'Bounded writing with a stuck DSH turn', reportIntervalMs: 60000 }).verdict, 'allow');
  operations.pushSignals({ signals: [signal('stuck-1', '2026-11-25T01:00:00Z'), signal('stuck-2', '2026-11-25T02:00:00Z')] });
  const round = await operations.topicRound('wechat'); assert.equal(round.status, 'recorded');
  choose(round.report.reportId, 'topic-1'); await operations.writeChosenDrafts();
  const draft = operations.overview().drafts[0];
  assert.match((await operations.draftTurnsStopped(draft.directiveId)).why, /还在 DSH 里跑/);
  assert.deepEqual(stops, []);
  clock.value += 91 * 60_000;
  assert.match((await operations.draftTurnsStopped(draft.directiveId)).why, /已经让它停下/);
  assert.deepEqual(stops, ['stuck-dsh-writer']);
  running = false;
  assert.deepEqual(await operations.draftTurnsStopped(draft.directiveId), { stopped: true });
  assert.equal(operations.retryDraft(draft.directiveId, true), true);
  assert.notEqual(config.workspaces.sessions({ taskRef: 'draft:' + draft.directiveId })[0].state, 'unknown');
});

test('an unattended checkpointed DSH writer past its deadline is stopped only through its exact turn', async t => {
  const stops = [], checkpoint = { afterSeq: 41, promptDigest: 'e'.repeat(64) };
  const { operations, command, choose, clock } = await setup(t, { workspaceRegistry: true,
    writer: { kind: 'dsh', bin: '/fixture/dsh' },
    observeDshTurn: async () => undefined,
    dshStop: async () => { throw new Error('a session-wide stop must not be used for a checkpointed turn'); },
    dshStopTurn: async (id, exact) => { stops.push([id, exact]); return true; },
    runWriter: async (agent, _directory, _prompt, _signal, _record, turn) => {
      nativeReceipt(agent, turn, 'wandering-dsh-writer');
      turn.onDshTurn?.(checkpoint);
      return undefined;
    },
  });
  assert.equal(command('ActivateCharter', { purpose: 'Bounded writing with a wandering DSH turn', reportIntervalMs: 60000 }).verdict, 'allow');
  operations.pushSignals({ signals: [signal('wander-1', '2026-11-25T01:00:00Z'), signal('wander-2', '2026-11-25T02:00:00Z')] });
  const round = await operations.topicRound('wechat'); assert.equal(round.status, 'recorded');
  choose(round.report.reportId, 'topic-1'); await operations.writeChosenDrafts();
  const draft = operations.overview().drafts[0];
  assert.equal((await operations.draftTurnsStopped(draft.directiveId)).checkingDsh, true);
  assert.deepEqual(stops, [], 'an unproven turn inside its deadline is only checked');
  clock.value += 91 * 60_000;
  assert.match((await operations.draftTurnsStopped(draft.directiveId)).why, /已经让它停下/);
  assert.deepEqual(stops, [['wandering-dsh-writer', checkpoint]]);
});

test('an Owner cancellation stops the exact checkpointed DSH writer without waiting for the deadline', async t => {
  const stops = [], checkpoint = { afterSeq: 7, promptDigest: 'c'.repeat(64) };
  const { operations, command, choose } = await setup(t, { workspaceRegistry: true,
    writer: { kind: 'dsh', bin: '/fixture/dsh' },
    observeDshTurn: async () => undefined,
    dshStop: async () => { throw new Error('a session-wide stop must not be used for a checkpointed turn'); },
    dshStopTurn: async (id, exact) => { stops.push([id, exact]); return true; },
    runWriter: async (agent, _directory, _prompt, _signal, _record, turn) => {
      nativeReceipt(agent, turn, 'cancelled-dsh-writer');
      turn.onDshTurn?.(checkpoint);
      return undefined;
    },
  });
  assert.equal(command('ActivateCharter', { purpose: 'Cancel a running DSH writer', reportIntervalMs: 60000 }).verdict, 'allow');
  operations.pushSignals({ signals: [signal('cancel-1', '2026-11-25T01:00:00Z'), signal('cancel-2', '2026-11-25T02:00:00Z')] });
  const round = await operations.topicRound('wechat'); assert.equal(round.status, 'recorded');
  choose(round.report.reportId, 'topic-1'); await operations.writeChosenDrafts();
  const draft = operations.overview().drafts[0];
  assert.equal(operations.cancelDraft({ draftId: draft.directiveId }), true);
  assert.match((await operations.draftTurnsStopped(draft.directiveId)).why, /已经让它停下/);
  assert.deepEqual(stops, [['cancelled-dsh-writer', checkpoint]]);
});

test('a cancelled DSH writer cut off without a terminal event is confirmed stopped once DSH reports the session idle', async t => {
  const checkpoint = { afterSeq: 9, promptDigest: 'd'.repeat(64) };
  let running;
  const { operations, command, choose } = await setup(t, { workspaceRegistry: true,
    writer: { kind: 'dsh', bin: '/fixture/dsh' },
    observeDshTurn: async () => undefined,
    dshTurnRunning: async () => running,
    dshStopTurn: async () => false,
    runWriter: async (agent, _directory, _prompt, _signal, _record, turn) => {
      nativeReceipt(agent, turn, 'cut-off-dsh-writer');
      turn.onDshTurn?.(checkpoint);
      return undefined;
    },
  });
  assert.equal(command('ActivateCharter', { purpose: 'Cancel a cut-off DSH writer', reportIntervalMs: 60000 }).verdict, 'allow');
  operations.pushSignals({ signals: [signal('cut-1', '2026-11-25T01:00:00Z'), signal('cut-2', '2026-11-25T02:00:00Z')] });
  const round = await operations.topicRound('wechat'); assert.equal(round.status, 'recorded');
  choose(round.report.reportId, 'topic-1'); await operations.writeChosenDrafts();
  const draft = operations.overview().drafts[0];
  assert.equal(operations.cancelDraft({ draftId: draft.directiveId }), true);
  assert.notEqual((await operations.draftTurnsStopped(draft.directiveId)).stopped, true, 'an unanswered probe proves nothing');
  running = false;
  assert.equal((await operations.draftTurnsStopped(draft.directiveId)).stopped, true);
  assert.equal(operations.overview().jobs.find(job => job.draftId === draft.directiveId).cancellationState, 'cancelled');
});

for (const retry of ['automatic', 'manual']) {
  test(`a draft whose missed DSH turn still runs shows in progress until ${retry} recovery`, async t => {
    let running = true, writes = 0, probe;
    const { operations, config, command, choose, clock } = await setup(t, { workspaceRegistry: true,
      writer: { kind: 'dsh', bin: '/fixture/dsh' },
      dshTurnRunning: async () => probe ? probe.promise : running,
      runWriter: async (agent, directory, _prompt, _signal, _record, turn) => {
        writes++; nativeReceipt(agent, turn, 'restarted-dsh-writer');
        await writeFile(join(directory, 'final.md'), '# 成稿标题\n\nWritten in DSH while Perpetua restarted.');
        await writeFile(join(directory, 'final.wx.html'), '<p>Written in DSH while Perpetua restarted.</p>');
        return undefined;
      },
    });
    assert.equal(command('ActivateCharter', { purpose: 'Bounded writing across a restart', reportIntervalMs: 60000 }).verdict, 'allow');
    operations.pushSignals({ signals: [signal('restart-1', '2026-11-25T01:00:00Z'), signal('restart-2', '2026-11-25T02:00:00Z')] });
    const round = await operations.topicRound('wechat'); assert.equal(round.status, 'recorded');
    choose(round.report.reportId, 'topic-1'); await operations.writeChosenDrafts();
    const draft = () => operations.overview().drafts[0];
    assert.equal(draft().status, 'blocked');
    assert.equal(await operations.writeChosenDrafts(), false, 'DSH still writes: nothing is picked up');
    assert.deepEqual([draft().status, draft().statusNote, draft().turnRunning], ['in_progress', '写稿 · DSH 还在跑', true]);
    running = false;
    assert.equal(await operations.writeChosenDrafts(), false, 'checked at most once a minute');
    clock.value += 61_000;
    if (retry === 'automatic') {
      assert.equal(await operations.writeChosenDrafts(), true, 'idle in DSH: the department picks the draft up by itself');
    } else {
      probe = Promise.withResolvers();
      const checking = operations.checkUnknownDrafts();
      assert.equal(operations.retryDraft(draft().directiveId, true), true);
      assert.deepEqual([draft().status, draft().statusNote, draft().turnRunning], ['in_review', '写好了，等你看稿', undefined]);
      probe.resolve(true);
      assert.equal(await checking, false, 'an earlier probe cannot restore a reconciled turn');
      assert.deepEqual([draft().status, draft().statusNote, draft().turnRunning], ['in_review', '写好了，等你看稿', undefined]);
    }
    assert.notEqual(config.workspaces.sessions({ taskRef: 'draft:' + draft().directiveId })[0].state, 'unknown');
    await operations.writeChosenDrafts();
    assert.equal(writes, 1, 'what DSH wrote goes on to review; it is not written again');
    assert.deepEqual([draft().status, draft().turnRunning], ['in_review', undefined]);
  });
}

for (const complete of [true, false]) {
  test(`an unavailable DSH probe does not close a stale writer (${complete ? 'retained article' : 'partial article'})`, async t => {
    let observed = 'unavailable', writes = 0, stopRequests = 0;
    const { operations, storage, config, command, choose, clock, kernel, reviews } = await setup(t, {
      workspaceRegistry: true, writer: { kind: 'dsh', bin: '/fixture/dsh' },
      dshTurnRunning: async () => {
        if (observed === 'unavailable') throw new Error('cannot contact DSH');
        return observed === 'running';
      },
      dshStop: async () => { stopRequests++; return false; },
      runWriter: async (agent, directory, _prompt, _signal, _record, turn) => {
        writes++; nativeReceipt(agent, turn, 'unobservable-dsh-writer-' + writes);
        await writeFile(join(directory, 'final.md'), '# Retained article');
        if (complete) await writeFile(join(directory, 'final.wx.html'), '<p>Complete layout</p>');
        return undefined;
      },
    });
    assert.equal(command('ActivateCharter', { purpose: 'Do not infer DSH exit', reportIntervalMs: 60000 }).verdict, 'allow');
    operations.pushSignals({ signals: [signal('unobservable-1', '2026-11-25T01:00:00Z')] });
    const round = await operations.topicRound('wechat');
    assert.equal(round.status, 'recorded');
    choose(round.report.reportId, 'topic-1');
    await operations.writeChosenDrafts();
    const draft = () => operations.overview().drafts[0];
    const initial = draft();
    const taskRef = 'draft:' + initial.directiveId;
    const job = () => storage.db.prepare('SELECT stage,state,reason FROM operations_draft_jobs WHERE draft_id=?').get(initial.directiveId);
    const session = () => config.workspaces.sessions({ taskRef })[0];
    clock.value += 91 * 60_000;
    assert.equal(await operations.writeChosenDrafts(), false);
    assert.equal(draft().statusNote, '内容创作部仍在核对 DSH 会话是否已停');
    assert.equal(session().state, 'unknown');
    assert.equal(job().state, 'blocked');
    assert.equal(draft().directory, initial.directory);
    assert.deepEqual([writes, reviews.length, stopRequests], [1, 0, 0]);

    observed = 'running';
    assert.match((await operations.draftTurnsStopped(initial.directiveId)).why, /没能发出停止请求/);
    assert.equal(session().state, 'unknown');
    assert.equal(stopRequests, 1);
    observed = 'idle';
    clock.value += 61_000;
    assert.equal(await operations.checkUnknownDrafts(), true);
    assert.equal(await operations.checkUnknownDrafts(), false, 'repeated observation cannot queue recovery twice');
    assert.notEqual(session().state, 'unknown');
    if (complete) {
      assert.equal(job().stage, 'review');
      await operations.writeChosenDrafts();
      assert.deepEqual([writes, reviews.length], [1, 0]);
    } else {
      assert.equal(job().reason, 'automatic_write_recovery');
      assert.notEqual(draft().directory, initial.directory);
      const reports = kernel.departmentReports('owner', 0).filter(report => report.factKey.startsWith('wechat-draft-retry-'));
      assert.equal(reports.length, 1);
      assert.match(reports[0].summary, /内容创作部确认上一轮结束后/);
      assert.doesNotMatch(reports[0].summary, /按老板要求/);
      assert.deepEqual([writes, reviews.length], [1, 0]);
    }
  });
}

test('DSH review timeout blocks the current review without restarting or duplicating work', async t => {
  let reviewerCalls=0, publishCalls=0;
  const { operations, storage, config, command, choose } = await setupWithOwnerReview(t, { workspaceRegistry:true,
    reviewer:{kind:'dsh',bin:'/fixture/dsh'},
    runReviewer:async (agent,_prompt,_signal,_record,turn)=>{
      reviewerCalls++;
      nativeReceipt(agent,turn,'review-stalled-native');
      throw new DshReviewTimedOut();
    },
    runPublish:async ()=>{publishCalls++;throw new Error('unexpected upload');},
  });
  assert.equal(command('ActivateCharter',{purpose:'Review timeout',reportIntervalMs:60000}).verdict,'allow');
  operations.pushSignals({signals:[signal('timeout-1','2026-11-25T01:00:00Z'),signal('timeout-2','2026-11-25T02:00:00Z')]});
  const round=await operations.topicRound('wechat');
  choose(round.report.reportId,'topic-1');
  await operations.writeChosenDrafts();
  const draft=operations.overview().drafts[0];
  assert.equal(draft.status,'blocked');
  const review=storage.db.prepare('SELECT state,result_json FROM content_reviews').get();
  assert.equal(review.state,'unknown');
  assert.equal(JSON.parse(review.result_json).reason,'dsh_review_timeout');
  const session=config.workspaces.sessions({taskRef:'draft:'+draft.directiveId})
    .find(item=>item.nativeSessionId==='review-stalled-native');
  assert.equal(session.uses.find(use=>use.operationId.startsWith('operations-review:')).state,'unknown');
  await operations.writeChosenDrafts();
  assert.equal(reviewerCalls,1);
  assert.equal(publishCalls,0);
});

test('a DSH review that changes the article folder does not count; other work in the archive does not void it', async t => {
  let stray = true, reviewerCalls = 0, ops;
  const { operations, storage, command, choose } = await setupWithOwnerReview(t, { workspaceRegistry: true,
    reviewer: { kind: 'dsh', bin: '/fixture/dsh' },
    runReviewer: async (_agent, prompt, _signal, _record, turn) => {
      reviewerCalls++;
      // Unrelated work elsewhere in the Owner's archive happens all the time and is not a change to this draft.
      await writeFile(join(turn.cwd, 'other-project-' + reviewerCalls + '.png'), 'someone else');
      if (stray) { stray = false; await writeFile(join(ops.overview().drafts[0].directory, 'stray-note.md'), 'written by a review'); }
      return reviewResult(reviewPackage(prompt));
    },
  });
  ops = operations;
  assert.equal(command('ActivateCharter', { purpose: 'Bounded writing with a DSH review', reportIntervalMs: 60000 }).verdict, 'allow');
  operations.pushSignals({ signals: [signal('review-1', '2026-11-25T01:00:00Z'), signal('review-2', '2026-11-25T02:00:00Z')] });
  const round = await operations.topicRound('wechat'); assert.equal(round.status, 'recorded');
  choose(round.report.reportId, 'topic-1'); await operations.writeChosenDrafts();
  const draft = operations.overview().drafts[0];
  const reviews = () => storage.db.prepare("SELECT state,result_json FROM content_reviews WHERE owner_id='owner' ORDER BY rowid").all();
  assert.equal(reviews()[0].state, 'unknown');
  assert.equal(JSON.parse(reviews()[0].result_json).reason, 'project_changed_during_review');
  assert.deepEqual(JSON.parse(reviews()[0].result_json).paths, ['stray-note.md']);
  assert.equal(operations.overview().drafts[0].status, 'blocked');
  assert.equal(operations.retryDraft(draft.directiveId), true);
  await operations.writeChosenDrafts();
  assert.equal(reviews().at(-1).state, 'passed', 'a review that changes nothing counts');
  assert.equal(operations.overview().drafts[0].status, 'in_review');
  assert.equal(reviews().length,2,'an explicit retry creates a new review after a recorded rejection');
  assert.equal(reviewerCalls,2,'the rejected native report was not re-interpreted as valid');
});

test('a retry after an interrupted finalization reuses the saved writer result from the project-folder session', async t => {
  let writes = 0;
  const { operations, config, command, choose, storage } = await setup(t, { workspaceRegistry: true,
    runWriter: async (agent, directory, _prompt, _signal, _record, turn) => {
      writes++; nativeReceipt(agent, turn, 'finished-writer');
      await writeFile(join(directory, 'final.md'), '# 稿件'); await writeFile(join(directory, 'final.wx.html'), '<p>稿件</p>');
      return '{"title":"稿件"}';
    },
  });
  assert.equal(command('ActivateCharter', { purpose: 'Bounded writing with retained results', reportIntervalMs: 60000 }).verdict, 'allow');
  operations.pushSignals({ signals: [signal('kept-1', '2026-11-25T01:00:00Z'), signal('kept-2', '2026-11-25T02:00:00Z')] });
  const round = await operations.topicRound('wechat');
  choose(round.report.reportId, 'topic-1'); await operations.writeChosenDrafts();
  const draft = operations.overview().drafts[0];
  const session = config.workspaces.sessions({ taskRef: 'draft:' + draft.directiveId })
    .find(item => item.uses.some(use => use.operationId.startsWith('operations-writer:')));
  assert.notEqual(session.cwd, draft.directory, 'the writer ran from the project folder');
  // Before the upgrade the writer ran inside the article folder; its receipt was saved but local finalization was cut off.
  storage.db.prepare('UPDATE workspace_sessions SET cwd=? WHERE id=?').run(draft.directory, session.sessionRef);
  storage.db.prepare("UPDATE operations_drafts SET state='failed',detail='interrupted' WHERE directive_id=?").run(draft.directiveId);
  storage.db.prepare("UPDATE operations_draft_jobs SET stage='write',state='blocked' WHERE draft_id=?").run(draft.directiveId);
  assert.equal(operations.retryDraft(draft.directiveId), true);
  const job = storage.db.prepare('SELECT reason FROM operations_draft_jobs WHERE draft_id=?').get(draft.directiveId);
  assert.equal(job.reason, 'retained_writer_receipt');
  assert.equal(operations.overview().drafts[0].directory, draft.directory, 'the original directory is kept');
  assert.equal(await operations.writeChosenDrafts(), true);
  assert.equal(operations.overview().drafts[0].state, 'written', 'the saved result is replayed from the folder it ran in');
  assert.equal(writes, 1);
});

test('a checked retry does not send a final.md the writer never laid out to review', async t => {
  const { operations, config, command, choose } = await setup(t, { workspaceRegistry: true,
    runWriter: async (agent, directory, _prompt, _signal, _record, turn) => {
      nativeReceipt(agent, turn, 'cut-off-writer');
      await writeFile(join(directory, 'final.md'), '# Half an article');
      return undefined;
    },
  });
  assert.equal(command('ActivateCharter', { purpose: 'Bounded writing with retained unknown results', reportIntervalMs: 60000 }).verdict, 'allow');
  operations.pushSignals({ signals: [signal('cut-1', '2026-11-25T01:00:00Z'), signal('cut-2', '2026-11-25T02:00:00Z')] });
  const round = await operations.topicRound('wechat');
  choose(round.report.reportId, 'topic-1'); await operations.writeChosenDrafts();
  const draft = operations.overview().drafts[0];
  operations.retryDraft(draft.directiveId, true);
  assert.notEqual(config.workspaces.sessions({ taskRef: 'draft:' + draft.directiveId })[0].state, 'unknown');
  assert.notEqual(operations.overview().drafts.find(item => item.directiveId === draft.directiveId)?.state, 'written',
    'without a layout written after it, final.md may be cut off');
});

test('the Owner can read a draft at any stage, and only the article file inside its own folder', async t => {
  const run = await setup(t);
  const insertDraft = (id, directory) => run.storage.db.prepare(`INSERT INTO operations_drafts VALUES
    ('owner','wechat',?,'r','topic-1','failed',?,?,?,'blocked')`).run(id, directory, run.clock.value, run.clock.value);
  const written = join(run.root, 'written');await mkdir(written);
  await writeFile(join(written, 'draft.md'), '# 初稿');
  insertDraft('written-draft', written);
  assert.deepEqual(await run.operations.draftText('written-draft'), { name: 'draft.md', text: '# 初稿' });
  await writeFile(join(written, 'final.md'), '# 定稿');
  assert.deepEqual(await run.operations.draftText('written-draft'), { name: 'final.md', text: '# 定稿' }, 'the final version wins');
  const empty = join(run.root, 'empty');await mkdir(empty);insertDraft('empty-draft', empty);
  assert.equal(await run.operations.draftText('empty-draft'), undefined);
  assert.equal(await run.operations.draftText('missing'), undefined);
  const server = controlServer(run.kernel, { ownerId: 'owner', token: 'read-draft', operations: run.operations });
  server.listen(0, '127.0.0.1');await once(server, 'listening');t.after(() => new Promise(resolve => server.close(resolve)));
  const read = async draftId => { const response = await fetch('http://127.0.0.1:' + server.address().port + '/v1/operations/drafts/' + draftId + '/text',
    { headers: { Authorization: 'Bearer read-draft' } }); return { status: response.status, body: await response.json() }; };
  assert.deepEqual(await read('written-draft'), { status: 200, body: { name: 'final.md', text: '# 定稿' } });
  assert.deepEqual(await read('empty-draft'), { status: 404, body: { error: 'draft_text_not_found' } });
});

test('the article page gets its pictures and a layout written after the text, never files outside the draft', async t => {
  const run = await setup(t);
  const folder = join(run.root, 'article');await mkdir(join(folder, 'shots'), { recursive: true });
  await writeFile(join(run.root, 'secret.png'), 'outside');
  await writeFile(join(folder, 'shots', 'a.png'), 'png-bytes');
  await writeFile(join(folder, 'final.md'), '# 定稿\n\n![图一](shots/a.png)\n![外面](../secret.png)\n![没有](shots/none.png)\n![远程](https://x.test/a.png)');
  run.storage.db.prepare(`INSERT INTO operations_drafts VALUES ('owner','wechat','article-draft','r','topic-1','written',?,?,?,'标题')`)
    .run(folder, run.clock.value, run.clock.value);
  const first = await run.operations.draftArticle('article-draft');
  assert.deepEqual([first.name, first.layout, Object.keys(first.images)], ['final.md', null, ['shots/a.png']]);
  assert.equal(first.images['shots/a.png'], 'data:image/png;base64,' + Buffer.from('png-bytes').toString('base64'));
  const later = new Date(Date.now() + 5_000);
  await writeFile(join(folder, 'final.wx.html'), '<p>排版</p>');await utimes(join(folder, 'final.wx.html'), later, later);
  assert.equal((await run.operations.draftArticle('article-draft')).layout, '<p>排版</p>');
  await writeFile(join(folder, 'shots', 'only-layout.jpg'), 'jpg-bytes');
  await writeFile(join(folder, 'final.wx.html'), '<p>排版</p><img src="shots/only-layout.jpg"><img src="../secret.png">');await utimes(join(folder, 'final.wx.html'), later, later);
  assert.deepEqual(Object.keys((await run.operations.draftArticle('article-draft')).images), ['shots/a.png', 'shots/only-layout.jpg'],
    'pictures only the layout names are read too, still never from outside the draft');
  const earlier = new Date(Date.now() - 60_000);
  await utimes(join(folder, 'final.wx.html'), earlier, earlier);
  assert.equal((await run.operations.draftArticle('article-draft')).layout, null, 'a layout older than the text lays out an earlier version');
  assert.equal(await run.operations.draftArticle('missing'), undefined);
});

test('an old review cut short by a restart with no trustworthy evidence remains blocked and sets the earlier verdict aside', async () => {
  const storage = await Storage.open(':memory:');
  const kernel = new Governance(storage);
  const at = Date.now() - 60_000;
  kernel.command('owner', { version: 1, projectId: 'wechat', type: 'CreateProject', commandId: 'create-wechat',
    payload: { title: '公众号', workspace: '/tmp/wechat-restart' } });
  const draftId = 'draft-restart-review';
  new Operations(storage.db, kernel, 'owner', { now: () => at });
  const old = kernel.reportFromDepartment('owner', { projectId: 'wechat', department: 'operations', reportId: 'old-verdict',
    factKey: 'wechat-draft-' + draftId + '-0', causationId: draftId, createdAt: at, kind: 'result', urgency: 'now',
    summary: '审完了，等你定', evidenceRefs: [draftId] });
  assert.equal(old.status, 'recorded');
  storage.db.prepare(`INSERT INTO operations_drafts(owner_id,project_id,directive_id,report_id,option_id,state,directory,started_at,finished_at,detail)
    VALUES ('owner','wechat',?,'topics','a','written','drafts/a',?,?,'AI 写完代码之后')`).run(draftId, at, at);
  storage.db.prepare(`INSERT INTO operations_draft_jobs(owner_id,draft_id,stage,state,retry_at,reason,revision,title,updated_at)
    VALUES ('owner',?,'review','running',NULL,'direct_review',0,'AI 写完代码之后',?)`).run(draftId, at);
  new Operations(storage.db, kernel, 'owner', { now: () => at + 1000 });
  const job = storage.db.prepare('SELECT state,reason FROM operations_draft_jobs WHERE draft_id=?').get(draftId);
  assert.deepEqual({ ...job }, { state: 'blocked', reason: 'review_interrupted' });
  const reports = storage.db.prepare("SELECT report_id,superseded_at,body FROM department_reports WHERE department='operations' ORDER BY sequence").all();
  assert.notEqual(reports[0].superseded_at, null, 'the verdict from before the re-review is no longer current');
  assert.equal(reports.at(-1).superseded_at, null);
  assert.match(JSON.parse(reports.at(-1).body).summary, /《AI 写完代码之后》的审稿回执未确认；现稿保留，不会自动重审/);
  storage.close();
});

function rewindNativeFixture(db,operationPattern) {
  // This fixture simulates a process death before the app recorded the terminal receipt. Its
  // initial run created real rows in both projections; rewind both, not just the UI/session view.
  db.prepare(`DELETE FROM execution_evidence WHERE operation_id LIKE ? AND kind IN ('stopped','completed')`).run(operationPattern);
  db.prepare(`UPDATE execution_attempts SET state='running',evidence_ref=NULL WHERE operation_id LIKE ?`).run(operationPattern);
  db.prepare(`UPDATE workspace_session_uses SET state='launching',finished_at=NULL,receipt=NULL WHERE operation_id LIKE ?`).run(operationPattern);
}

test('a native review cut short by a restart stays blocked without proven exit, even after the deadline', async t => {
  const run = await setupWithOwnerReview(t, { workspaceRegistry: true });
  assert.equal(run.command('ActivateCharter', { purpose: 'Publish reviewed articles', reportIntervalMs: 60000 }).verdict, 'allow');
  assert.equal(run.command('RecordProjectDirective', { kind: 'handover', payload: { department: 'operations' } }).verdict, 'allow');
  run.operations.pushSignals({signals:[signal('1','2026-11-25T01:00:00Z')]});
  run.choose((await run.operations.topicRound('wechat')).report.reportId,'topic-1');
  await run.operations.writeChosenDrafts();
  assert.equal(run.reviews.length, 1);
  // The daemon stopped while the reviewer was running: its turn was launching, and startup marks it unknown.
  rewindNativeFixture(run.storage.db,'operations-review:%');
  run.storage.db.prepare("UPDATE content_reviews SET state='running'").run();
  run.storage.db.prepare("UPDATE operations_draft_jobs SET stage='review',state='running'").run();
  run.config.workspaces.recoverLaunching();
  const restored = new Operations(run.storage.db, run.kernel, 'owner', run.config);
  assert.equal(restored.overview().jobs[0].state, 'blocked');
  run.clock.value += 24*60*60_000;
  assert.equal(await restored.writeChosenDrafts(),false);
  assert.equal(run.reviews.length,1,'time alone is not a native exit receipt');
  assert.equal(run.writes.length, 1);
});


test('restart claims only the exact terminal DSH review and never auto-uploads or repeats it', async t => {
  for (const mode of ['completed','incomplete','different current attempt','changed material']) await t.test(mode, async t=>{
    const checkpoint = {afterSeq:3,promptDigest:'a'.repeat(64)};
    let calls = 0, observed = 0, raw;
    const run = await setupWithOwnerReview(t,{disk:true,workspaceRegistry:true,reviewer:{kind:'dsh',bin:'/fixture/dsh'},
      runReviewer:async(agent,prompt,_signal,_record,turn)=>{
        calls++; nativeReceipt(agent,turn,'restart-exact-review'); turn.onDshTurn(checkpoint);
        const frozen = reviewPackage(prompt);
        raw = mode === 'incomplete' ? incompleteReview(frozen,'稿件读不全。') : reviewResult(frozen,'本轮审稿的短意见。');
        return raw;
      },
      observeDshTurn: async (native,saved)=>{
        observed++;
        assert.equal(native,'restart-exact-review'); assert.deepEqual(saved,checkpoint);
        return {state:'completed',text:raw};
      },
    });
    assert.equal(run.command('ActivateCharter',{purpose:'Recover the exact review once',reportIntervalMs:60000}).verdict,'allow');
    assert.equal(run.command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}}).verdict,'allow');
    const {draftId} = run.operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.test/source']});
    assert.equal(await run.operations.writeChosenDrafts(),true);
    const view = run.operations.overview();
    const reviewId = view.contentReviews[0].reviewId;
    const operationId = 'operations-review:' + reviewId;
    // Model the real persisted crash point: launch/checkpoint/baseline saved, local report not committed.
    const db = run.storage.db;
    rewindNativeFixture(db,operationId);
    db.prepare("UPDATE content_reviews SET state='running',result_json=NULL,finished_at=NULL WHERE review_id=?").run(reviewId);
    db.prepare("UPDATE operations_draft_jobs SET stage='review',state='running',reason=NULL,revision=? WHERE draft_id=?")
      .run(mode === 'different current attempt' ? 1 : 0,draftId);
    db.exec('DELETE FROM operations_draft_approval_targets; DELETE FROM draft_approvals; DELETE FROM operations_publications;');
    if (mode === 'changed material') await writeFile(join(view.drafts[0].directory,'final.md'),'# No longer the frozen manuscript');
    run.storage.close();
    const storage = await Storage.open(run.storagePath);
    t.after(()=>storage.close());
    const workspaces = new WorkspaceRegistry(storage.db,'owner',{dataDirectory:join(run.root,'data'),now:run.config.now});
    workspaces.recoverLaunching();
    const restored = new Operations(storage.db,new Governance(storage,{now:run.config.now}),'owner',{...run.config,workspaces});
    assert.equal(restored.overview().jobs[0].reason,'review_interrupted');
    assert.equal(await restored.checkUnknownDrafts(),mode !== 'different current attempt');
    const state = restored.overview(), review = state.contentReviews[0];
    const use = workspaces.sessionForOperation(operationId).uses.find(use=>use.operationId===operationId);
    assert.equal(state.jobs[0].state,mode === 'completed' ? 'complete' : 'blocked');
    assert.equal(review.state,mode === 'completed' ? 'passed' : 'unknown');
    assert.equal(mode === 'different current attempt' ? use.state : use.receipt.outcome,
      mode === 'different current attempt' ? 'unknown' : mode === 'completed' ? 'completed' : 'failed');
    if (mode === 'completed') assert.equal(review.result.report,'本轮审稿的短意见。');
    if (mode === 'incomplete') assert.equal(review.result.diagnostic,'稿件读不全。');
    if (mode === 'changed material') assert.equal(review.result.reason,'draft_changed_during_review');
    assert.ok(observed>0);
    assert.equal(await restored.writeChosenDrafts(),false);
    assert.equal(calls,1);
    assert.equal(state.publications.length,0);
    assert.equal(storage.db.prepare('SELECT count(*) AS n FROM draft_approvals').get().n,0);
  });
});

test('restart does not relaunch a native DSH review whose exit remains unknown', async t => {
  let running, reviewCalls = 0;
  const run = await setupWithOwnerReview(t, { workspaceRegistry: true, reviewer: { kind: 'dsh', bin: '/fixture/dsh' },
    dshTurnRunning: async () => running,
    runReviewer: async (agent, prompt, _signal, _record, turn) => {
      nativeReceipt(agent, turn, 'restart-dsh-review-' + ++reviewCalls);
      return reviewResult(reviewPackage(prompt));
    },
  });
  assert.equal(run.command('ActivateCharter', { purpose: 'Verify native review exit', reportIntervalMs: 60000 }).verdict, 'allow');
  run.operations.pushSignals({ signals: [signal('native-review', '2026-11-25T01:00:00Z')] });
  run.choose((await run.operations.topicRound('wechat')).report.reportId, 'topic-1');
  await run.operations.writeChosenDrafts();
  assert.equal(reviewCalls, 1);
  // Simulate a daemon restart after Desktop accepted the review but before the local exit receipt.
  rewindNativeFixture(run.storage.db,'operations-review:%');
  run.storage.db.prepare("UPDATE content_reviews SET state='running'").run();
  run.storage.db.prepare("UPDATE operations_draft_jobs SET stage='review',state='running'").run();
  run.config.workspaces.recoverLaunching();
  run.clock.value += 91 * 60_000;
  const restored = new Operations(run.storage.db, run.kernel, 'owner', run.config);
  assert.equal(restored.overview().jobs[0].state, 'blocked');
  assert.equal(await restored.writeChosenDrafts(), false);
  assert.equal(reviewCalls, 1);
  const draft = restored.overview().drafts[0];
  assert.equal(draft.statusNote, '内容创作部仍在核对 DSH 会话是否已停');
  running = false;
  run.clock.value += 61_000;
  assert.equal(await restored.writeChosenDrafts(), true);
  assert.equal(await restored.writeChosenDrafts(), true);
  assert.equal(await restored.writeChosenDrafts(), false);
  assert.deepEqual([reviewCalls, run.writes.length], [2, 1]);
});

test('cancelling a reviewed draft withdraws its stale publication approval, including on legacy upgrade', async t => {
  const run = await setup(t, { disk: true, runWriter: async (_agent,directory) => {
    await writeFile(join(directory,'final.md'),'# 核对稿件');
    await writeFile(join(directory,'final.wx.html'),'<p>核对稿件</p>');
    return '{"title":"核对稿件"}';
  } });
  const work = async (title, suffix) => {
    const {status,draftId} = run.operations.startDraftFromLinks({ projectId:'wechat', urls:['https://example.com/'+suffix], title });
    assert.equal(status,'accepted');
    assert.equal(await run.operations.writeChosenDrafts(),true);
    return {draftId,reportId:run.operations.overview().publications.find(p=>p.draftId===draftId).reportId};
  };
  const cancelled = await work('取消这篇','cancel'), live = await work('保留这篇','live');
  const pending = (kernel = run.kernel) => {
    const feed = kernel.secretaryFeed('owner',0,100,true);
    return [...feed.olderPending,...feed.entries.flatMap(entry=>entry.reports??[])]
      .filter(row=>row.state==='open').map(row=>row.reportId).sort();
  };
  assert.deepEqual(pending(), [cancelled.reportId,live.reportId].sort());
  run.clock.value += 1;
  assert.equal(run.operations.cancelDraft({draftId:cancelled.draftId}),true);
  assert.equal(run.operations.cancelDraft({draftId:cancelled.draftId}),true);
  assert.deepEqual(pending(), [live.reportId]);
  assert.equal(run.choose(cancelled.reportId,'publish').verdict,'deny');
  const history = run.kernel.departmentReports('owner',0);
  assert.equal(history.find(row=>row.reportId===cancelled.reportId).state,'superseded');
  assert.equal(history.find(row=>row.reportId===live.reportId).state,'open');
  assert.equal(run.operations.overview().publications.find(p=>p.draftId===cancelled.draftId).state,'held');

  // Reproduce a database from before this data-only migration: terminal draft, linked open decision.
  run.storage.db.prepare('UPDATE department_reports SET superseded_at=NULL WHERE owner_id=? AND report_id=?').run('owner',cancelled.reportId);
  assert.deepEqual(pending(), [cancelled.reportId,live.reportId].sort());
  // Run the exact historical data migration, not 'the last migration' (later schema changes can be appended).
  run.storage.db.exec(cancelledPublicationDecisionsMigration);
  run.storage.close();
  const upgraded = await Storage.open(run.storagePath);
  t.after(()=>upgraded.close());
  const restored = new Governance(upgraded,{now:()=>run.clock.value});
  assert.deepEqual(pending(restored),[live.reportId]);
  assert.equal(restored.departmentReports('owner',0).find(row=>row.reportId===cancelled.reportId).state,'superseded');
});

test('cancelled draft lifecycle is available by ID outside the summary and before any text was written', async t => {
  const { operations,storage,kernel,clock } = await setup(t);
  const {draftId,status} = operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.com/old']});
  assert.equal(status,'accepted');
  assert.equal(operations.cancelDraft({draftId}),true);
  const insert = storage.db.prepare("INSERT INTO operations_drafts(owner_id,project_id,directive_id,report_id,option_id,state,directory,started_at,detail) VALUES('owner','wechat',?,'r','o','failed','/tmp/fixture-no-file',?,'pending')");
  for (let i=0;i<21;i++) insert.run('newer-'+i,clock.value+i+1);
  assert.ok(!operations.overview().drafts.some(row=>row.directiveId===draftId));
  assert.equal(await operations.draftText(draftId),undefined);
  const server = controlServer(kernel,{ownerId:'owner',token:'draft-lifecycle-fixture',operations});
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
  const url='http://127.0.0.1:'+server.address().port+'/v1/operations/drafts/';
  assert.equal((await fetch(url+draftId+'/lifecycle')).status,401);
  const read=(suffix)=>fetch(url+suffix,{headers:{Authorization:'Bearer draft-lifecycle-fixture'}});
  const res=await read(draftId+'/lifecycle');
  assert.equal(res.status,200);
  const state=await res.json();
  assert.equal(state.draft.directiveId,draftId);
  assert.equal(state.draft.status,'cancelled');
  assert.equal(state.job.cancellationState,'cancelled');
  assert.equal((await read(draftId+'/article')).status,404);
  assert.equal((await read('not-a-draft/lifecycle')).status,404);
});

test('image-rejected writing keeps output for checked recovery and never rewrites automatically', async t => {
  for (const hasLayout of [true,false]) await t.test(hasLayout?'complete files':'partial files', async t => {
    let writes=0;
    const run=await setup(t,{workspaceRegistry:true,writer:{kind:'dsh',bin:'/fixture/dsh'},
      runWriter:async(agent,directory,prompt,_signal,_record,turn)=>{
      writes++;
      nativeReceipt(agent,turn,'permanent-image-writer');
      assert.match(prompt,/再排版/);
      await writeFile(join(directory,'final.md'),'# 已落盘\n\n这部分必须原样保留。');
      if(hasLayout)await writeFile(join(directory,'final.wx.html'),'<p>排版已就绪</p>');
      throw new DshImageInputRejected();
    }});
    assert.equal(run.command('ActivateCharter',{purpose:'Preserve retained editorial output',reportIntervalMs:60000}).verdict,'allow');
    assert.equal(run.command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}}).verdict,'allow');
    const result=run.operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.com/source']});
    assert.equal(result.status,'accepted');
    assert.equal(await run.operations.writeChosenDrafts(),true);
    assert.equal(writes,1);
    const draft=run.operations.overview().drafts[0];
    assert.equal(draft.state,'failed');
    const job=run.operations.overview().jobs[0];
    assert.deepEqual([job.stage,job.state],['write','blocked']);
    assert.match(job.reason,/图片输入被拒，本轮已结束/);
    assert.equal(await run.operations.checkUnknownDrafts(),false,'a proved terminal failure is not treated as an unknown process');
    assert.equal(run.operations.retryDraft(result.draftId),false,'no unchecked retry for permanent input error');
    assert.equal(run.operations.retryDraft(result.draftId,true),hasLayout);
    assert.equal(writes,1);
    assert.equal(await readFile(join(draft.directory,'final.md'),'utf8'),'# 已落盘\n\n这部分必须原样保留。');
    assert.equal(run.operations.overview().jobs[0].stage,hasLayout?'review':'write');
  });
});

for (const phase of ['write', 'review']) for (const failure of ['image_unscreenable','rate_limited']) {
  test(`restart records the exact checkpointed DSH ${failure} before a ${phase} retry`, async t => {
    let writes = 0, reviews = 0, evidence, terminalReadable = false, completed = false;
    const checkpoint = { afterSeq: 20, promptDigest: 'a'.repeat(64) };
    const run = await setup(t, { workspaceRegistry: true, writer: { kind: 'dsh', bin: '/fixture/dsh' },
      reviewer: { kind: 'dsh', bin: '/fixture/dsh' },
      dshTurnRunning: async () => { throw new Error('checkpointed turn must not be treated as generic idle'); },
      observeDshTurn: async (id, saved) => {
        assert.equal(id, phase === 'write' ? 'cold-writer' : 'cold-reviewer');
        assert.deepEqual(saved, checkpoint);
        if (completed) return { state: 'completed', text: '已有的审稿意见' };
        if (!terminalReadable) return undefined;
        evidence = true;
        return { state: 'failed', reason: failure };
      },
      runWriter: async (agent, directory, _prompt, _signal, _record, turn) => {
        writes++; nativeReceipt(agent, turn, 'cold-writer');
        turn.onDshTurn(checkpoint);
        await writeFile(join(directory, 'final.md'), '# Retained local draft');
        return '{"title":"Retained local draft"}';
      },
      runReviewer: async (agent, prompt, _signal, _record, turn) => {
        reviews++; nativeReceipt(agent, turn, 'cold-reviewer');
        turn.onDshTurn(checkpoint);
        return reviewResult(reviewPackage(prompt));
      },
    });
    assert.equal(run.command('ActivateCharter',{purpose:'Preserve restart evidence',reportIntervalMs:60000}).verdict,'allow');
    assert.equal(run.command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}}).verdict,'allow');
    const { draftId } = run.operations.startDraftFromLinks({ projectId: 'wechat', urls: ['https://example.com/source'] });
    await run.operations.writeChosenDrafts();
    if (phase==='review') {
      assert.equal((await run.operations.requestReview({draftId})).status,'queued');
      assert.equal(await run.operations.writeChosenDrafts(),true);
    }
    const directory = run.operations.overview().drafts[0].directory;
    const prefix = phase === 'write' ? 'operations-writer:%' : 'operations-review:%';
    rewindNativeFixture(run.storage.db,prefix);
    run.storage.db.prepare("UPDATE operations_draft_jobs SET stage=?,state='running'").run(phase);
    if (phase === 'write') run.storage.db.prepare("UPDATE operations_drafts SET state='writing'").run();
    else run.storage.db.prepare("UPDATE content_reviews SET state='running'").run();
    run.config.workspaces.recoverLaunching();
    const restored = new Operations(run.storage.db, run.kernel, 'owner', run.config);
    assert.equal(await restored.checkUnknownDrafts(), false, 'no exact end: keep the existing draft and do not retry');
    assert.equal((await restored.retryDraftAfterCheck(draftId,true)).ok, false, 'manual stop alone cannot supply the exact result');
    assert.equal(await restored.writeChosenDrafts(), false);
    assert.deepEqual([writes,reviews], [1,phase==='review'?1:0]);
    // Leave the same operation unknown until its typed terminal record is readable.
    // Generic exact ends are exercised independently; a terminal event cannot change its reason later.
    if (phase === 'review') {
      completed = true;
      // This journal result belongs to the old revision, so it cannot settle the current work.
      run.storage.db.prepare("UPDATE operations_draft_jobs SET revision=1 WHERE draft_id=?").run(draftId);
      run.clock.value += 60_000;
      assert.equal(await restored.checkUnknownDrafts(), false, 'an older native revision cannot settle this review');
      assert.equal(await restored.writeChosenDrafts(), false);
      assert.deepEqual([writes,reviews], [1,phase==='review'?1:0]);
      run.storage.db.prepare("UPDATE operations_draft_jobs SET revision=0 WHERE draft_id=?").run(draftId);
      completed = false;
    }
    terminalReadable = true;
    run.clock.value += 60_000;
    assert.equal(await restored.checkUnknownDrafts(), true);
    assert.equal(evidence, true);
    const ctx = run.config.workspaces.sessions({ taskRef: 'draft:'+draftId }).find(s => s.nativeSessionId === (phase === 'write' ? 'cold-writer' : 'cold-reviewer'));
    assert.equal(ctx.state, failure==='image_unscreenable'?'unavailable':'available');
    assert.equal(ctx.uses[0].receipt.reason, failure);
    assert.equal(restored.overview().drafts[0].directory, directory);
    assert.equal(restored.overview().jobs[0].state, 'blocked');
    if(failure==='rate_limited') {
      assert.equal(restored.overview().jobs[0].reason,'rate_limited');
      assert.match(restored.overview().drafts[0].statusNote,/限流/);
      assert.equal(await restored.checkUnknownDrafts(),false,'known rate limits must not relaunch after the next check');
    } else assert.match(restored.overview().jobs[0].reason,/图片输入被拒/);
    assert.equal(await restored.writeChosenDrafts(), false);
    assert.deepEqual([writes,reviews], [1,phase==='review'?1:0]);
    assert.equal(await readFile(join(directory, 'final.md'), 'utf8'), '# Retained local draft');
  });
}

test('an explicit independent review keeps the Markdown version when generated layout or previews change', async t => {
  let seen = 0, folder;
  const run = await setup(t, { workspaceRegistry: true,
    runReviewer: async (agent, prompt, _signal, _record, turn) => {
      nativeReceipt(agent, turn, 'editorial-render-scope-' + ++seen);
      const frozen = reviewPackage(prompt);
      assert.equal(Object.hasOwn(frozen, 'html'), false);
      if (folder) await writeFile(join(folder, 'final.wx.html'), '<img src="shots/missing-rendered-preview.png">');
      return reviewResult(frozen);
    },
  });
  assert.equal(run.command('ActivateCharter',{purpose:'Review the existing Markdown, not the rendered layout',reportIntervalMs:60000}).verdict,'allow');
  assert.equal(run.command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}}).verdict,'allow');
  const { draftId } = run.operations.startDraftFromLinks({ projectId:'wechat', urls:['https://example.com/source'] });
  assert.equal(await run.operations.writeChosenDrafts(), true);
  folder = run.operations.overview().drafts[0].directory;
  assert.equal((await run.operations.requestReview({draftId})).status,'queued');
  assert.equal(await run.operations.writeChosenDrafts(),true);
  const original = run.storage.db.prepare('SELECT package_digest FROM content_reviews WHERE draft_id=? ORDER BY rowid DESC').get(draftId);
  await mkdir(join(folder, 'shots'), { recursive:true });
  const oversized = join(folder, 'shots', 'large-unrelated-preview.png');
  await writeFile(oversized, 'preview');
  await truncate(oversized, 65 * 1024 * 1024);
  const result = await run.operations.requestReview({ draftId, expectedPackageDigest: original.package_digest });
  assert.equal(result.status, 'queued');
  assert.equal(await run.operations.writeChosenDrafts(), true);
  const review = run.storage.db.prepare('SELECT state,package_digest,upload_digest FROM content_reviews WHERE review_id=?').get(result.reviewId);
  assert.deepEqual({ ...review }, { state:'passed', package_digest:original.package_digest, upload_digest:null });
  assert.equal(seen, 2);
  const artifacts = run.config.workspaces.artifacts({ taskRef:'draft:' + draftId })
    .filter(item => item.relativePath.includes('/reviews/' + result.reviewId + '/files/'));
  assert.ok(artifacts.some(item => item.relativePath.endsWith('/final.md')));
  assert.ok(artifacts.some(item => item.relativePath.includes('/sources/')));
  assert.ok(artifacts.every(item => !/final[.]wx[.]html|[/]shots[/]/.test(item.relativePath)));
});

test('persisted Finder-aware v2 workspace evidence remains readable when new reviews still use v1', async t => {
  const cwd = await mkdtemp(join(tmpdir(),'review-proof-v2-'));
  t.after(() => rm(cwd,{recursive:true,force:true}));
  const nested = join(cwd,'notes'), entry = join(nested,'keep.md');
  await mkdir(nested); await writeFile(entry,'original');
  const ds = await lstat(nested), f = await lstat(entry);
  const inventory = [['notes',[ds.ino,ds.mode].join(':')],
    ['notes/keep.md',[f.ino,f.mode,f.size,f.mtimeMs,f.ctimeMs].join(':')]];
  const digest = createHash('sha256').update(JSON.stringify(inventory)).digest('hex');
  const operations = Object.create(Operations.prototype);
  operations.config = {workspaces:{
    artifacts:()=>[{id:'record',operationId:'review-op:dsh-review-workspace-before',sourceDigest:'bundle'}],
    readArtifact:()=>({status:'read',encoding:'utf8',content:JSON.stringify({version:2,digest})}),
    resolveProjectPath:(_id,path)=>path,
  }};
  const session = {projectId:'wechat',taskRef:'draft:fixture',sessionRef:'fixture',backend:'dsh',cwd};
  await writeFile(join(nested,'.DS_Store'),'Finder');
  assert.equal(await operations.reviewWorkspaceProof(session,'review-op',{packageDigest:'bundle'}),'unchanged');
  await writeFile(entry,'real content changed');
  assert.equal(await operations.reviewWorkspaceProof(session,'review-op',{packageDigest:'bundle'}),'changed');
});

test('retained DSH output after restart still needs exact output, frozen material and read-only evidence', async t=>{
  for (const mode of ['clean','existing decision','changed workspace','missing baseline','missing output','wrong artifact','manual retry']) await t.test(mode,async t=>{
    let calls=0, uploads=0;
    const checkpoint={afterSeq:3,promptDigest:'a'.repeat(64)};
    const run=await setupWithOwnerReview(t,{disk:true,workspaceRegistry:true,reviewer:{kind:'dsh',bin:'/fixture/dsh'},
      runWriter:async(_agent,dir)=>{
        await writeFile(join(dir,'final.md'),'# Fixed manuscript');
        await writeFile(join(dir,'final.wx.html'),'<p>Fixed manuscript</p>');
        return '{"title":"Fixed manuscript"}';
      },
      runReviewer:async(agent,prompt,_signal,_record,turn)=>{
        calls++;
        nativeReceipt(agent,turn,'restart-retained-dsh-review'); turn.onDshTurn(checkpoint);
        if (mode==='changed workspace' || mode==='manual retry')
          await writeFile(join(run.operations.overview().drafts[0].directory,'reviewer-wrote.txt'),'An unapproved change to the article folder.');
        return reviewResult(reviewPackage(prompt),'这轮审稿有明确意见。');
      },
      runPublish:async()=>{ uploads++; return {mediaId:'unexpected-upload',images:0}; },
      observeDshTurn:async()=>{throw Error('The retained receipt does not need a journal lookup');},
    });
    assert.equal(run.command('ActivateCharter',{purpose:'Verify a retained DSH receipt',reportIntervalMs:60000}).verdict,'allow');
    assert.equal(run.command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}}).verdict,'allow');
    const {draftId}=run.operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.test/source']});
    const db=run.storage.db;
    if (mode === 'clean') db.exec(`CREATE TRIGGER fail_first_review_decision BEFORE INSERT ON department_reports
      WHEN NEW.fact_key LIKE 'wechat-draft-%' BEGIN SELECT RAISE(ABORT,'first review decision unavailable'); END`);
    assert.equal(await run.operations.writeChosenDrafts(),true);
    if (mode === 'clean') {
      assert.ok(run.operations.overview().publications.every(item=>item.state==='held'));
      db.exec('DROP TRIGGER fail_first_review_decision');
    }
    const priorPublication = mode === 'existing decision' ? run.operations.overview().publications[0] : undefined;
    const reviewId=run.operations.overview().contentReviews[0].reviewId, op='operations-review:'+reviewId;
    const old=run.config.workspaces.sessionForOperation(op), use=old.uses.find(u=>u.operationId===op);
    assert.equal(use.state,'finished');
    assert.ok(use.receipt.outputRef);
    db.prepare("UPDATE content_reviews SET state='running',result_json=NULL,finished_at=NULL WHERE review_id=?").run(reviewId);
    db.prepare("UPDATE operations_draft_jobs SET stage='review',state='running',reason=NULL WHERE draft_id=?").run(draftId);
    if (mode !== 'existing decision')
      db.exec('DELETE FROM operations_draft_approval_targets; DELETE FROM draft_approvals; DELETE FROM operations_publications;');
    if (mode==='missing baseline') {
      const baseline=run.config.workspaces.artifacts({sessionRef:old.sessionRef})
        .find(a=>a.operationId===op+':dsh-review-workspace-before');
      await rm(baseline.path);
    }
    if (mode==='missing output') await rm(run.config.workspaces.readArtifact(use.receipt.outputRef).artifact.path);
    if (mode==='wrong artifact') {
      const baseline=run.config.workspaces.artifacts({sessionRef:old.sessionRef})
        .find(a=>a.operationId===op+':dsh-review-workspace-before');
      db.prepare('UPDATE workspace_session_uses SET receipt=? WHERE operation_id=?')
        .run(JSON.stringify({...use.receipt,outputRef:baseline.id}),op);
    }
    run.storage.close();
    const storage=await Storage.open(run.storagePath); t.after(()=>storage.close());
    const registry=new WorkspaceRegistry(storage.db,'owner',{dataDirectory:join(run.root,'data'),now:run.config.now});
    registry.recoverLaunching();
    const kernel=new Governance(storage,{now:run.config.now});
    const restored=new Operations(storage.db,kernel,'owner',{...run.config,workspaces:registry});
    assert.equal(restored.overview().jobs[0].reason,'review_interrupted');
    if (mode==='manual retry') assert.equal((await restored.retryDraftAfterCheck(draftId)).ok,true);
    assert.equal(await restored.writeChosenDrafts(),true);
    const result=restored.overview();
    const accepted = mode === 'clean' || mode === 'existing decision';
    assert.equal(result.jobs[0].state,mode==='clean'?'pending':accepted?'complete':'blocked');
    assert.equal(result.contentReviews[0].state,accepted?'passed':'unknown');
    if (accepted) assert.equal(result.contentReviews[0].result.report,'这轮审稿有明确意见。');
    else assert.equal(result.contentReviews[0].result.reason,['missing output','wrong artifact'].includes(mode)?'invalid_review_evidence':'late_review_read_only_unverified');
    if (mode === 'clean') {
      assert.equal(result.jobs[0].reason,'review_finalization');
      assert.equal(result.publications.length,0);
      assert.equal(await restored.writeChosenDrafts(),true,'finalize the first Owner decision without invoking DSH');
      assert.equal(restored.overview().jobs[0].state,'complete');
      assert.equal(restored.overview().publications.length,1);
      const decisions=kernel.departmentReports('owner',0).filter(r=>r.kind==='decision' && r.state==='open' && r.causationId===draftId);
      assert.equal(decisions.length,1);
      assert.ok(decisions[0].decision.options.some(o=>o.id==='publish'));
    } else if (mode === 'existing decision') {
      assert.ok(priorPublication);
      assert.deepEqual(result.publications,[priorPublication],'never replace an existing Owner decision');
    } else {
      assert.equal(result.publications.length,0);
      assert.equal(storage.db.prepare('SELECT count(*) AS n FROM draft_approvals').get().n,0);
    }
    assert.equal(await restored.writeChosenDrafts(),false);
    assert.equal(calls,1);
    assert.equal(uploads,0);
  });
});

test('a withdrawn Lab source does not retain a verified stopped reviewer footprint', async t => {
  const checkpoint={afterSeq:5,promptDigest:'b'.repeat(64)};
  let raw, observations=0, reviews=0, terminal=false;
  const run=await setupWithOwnerReview(t,{disk:true,workspaceRegistry:true,reviewer:{kind:'dsh',bin:'/fixture/dsh'},
    runReviewer:async(agent,prompt,_signal,_record,turn)=>{
      ++reviews; nativeReceipt(agent,turn,'stale-lab-native-'+reviews); turn.onDshTurn(checkpoint);
      raw=reviewResult(reviewPackage(prompt)); return raw;
    },observeDshTurn:async(native,saved)=>{
      assert.equal(native,'stale-lab-native-1');
      if (!terminal) return undefined;
      assert.deepEqual(saved,checkpoint); ++observations; return {state:'completed',text:raw};
    }});
  const {clock,storage,kernel,operations,command}=run;
  assert.equal(command('ActivateCharter',{purpose:'Retain an exact ended review',reportIntervalMs:60000}).verdict,'allow');
  assert.equal(command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}}).verdict,'allow');
  await mkdir(join(run.root,'lab'),{recursive:true});
  assert.equal(command('CreateProject',{title:'实验室',workspace:join(run.root,'lab')},'lab').verdict,'allow');
  assert.equal(command('ActivateCharter',{purpose:'Prepare one source fixture',reportIntervalMs:60000},'lab').verdict,'allow');
  assert.equal(command('RecordProjectDirective',{kind:'handover',payload:{department:'lab'}},'lab').verdict,'allow');
  const output = {summary:'Only this accepted finding was approved.',facts:[{claim:'Fixture finding',source:'fixture-A'}],inferences:[],
    unknowns:[],counterEvidence:[],recommendation:{action:'park',reason:'Bounded example',nextStep:'None',estimatedUnits:0,stopCondition:'Report ready'}};
  let calls=0;
  const lab=new IdeaExploration(storage.db,kernel,{now:()=>clock.value,agentFor:()=>({kind:'codex',bin:'/fixture/codex'}),
    runAgent:async()=>{calls++;return JSON.stringify(output);}});
  assert.equal(lab.capture('owner',{ideaId:'versioned-lab',text:'Use a bounded fixture',messageId:'versioned-lab-message'}).status,'captured');
  const accepted = lab.start('owner',{requestId:'versioned-lab-request',ideaId:'versioned-lab',expectedVersion:1,projectId:'lab',
    question:'Check the supplied fixture',criteria:'One grounded result',maxUnits:1,maxAttempts:1,
    deadline:clock.value+60000,reviewAt:clock.value+60000});
  assert.equal(accepted.status,'accepted');
  const tickets = new TicketIndex(storage.db,'owner',()=>clock.value);
  tickets.indexDepartmentRecords();
  const ticket = tickets.forRecord('exploration',accepted.explorationId).key;
  assert.equal(await lab.tick(),true);
  const report=lab.detail('owner','versioned-lab').reports[0];
  const result=operations.startDraftFromLinks({projectId:'wechat',operationId:'research-handoff',
    research:[ticket],expectedResearchDigests:{[ticket]:report.digest},note:'A researched editor fixture'});
  assert.equal(result.status,'accepted');
  assert.equal(await operations.writeChosenDrafts(),true);
  assert.equal(reviews,1);
  const reviewId=operations.overview().contentReviews[0].reviewId;
  const op='operations-review:'+reviewId;
  const db=storage.db;
  rewindNativeFixture(db,op);
  db.prepare("UPDATE content_reviews SET state='running',result_json=NULL,finished_at=NULL WHERE review_id=?").run(reviewId);
  db.prepare("UPDATE operations_draft_jobs SET stage='review',state='running',reason=NULL WHERE draft_id=?").run(result.draftId);
  db.exec('DELETE FROM operations_draft_approval_targets; DELETE FROM draft_approvals; DELETE FROM operations_publications;');
  const prior=lab.detail('owner','versioned-lab');
  assert.equal(lab.decide('owner',{decisionId:'park-versioned-lab',ideaId:'versioned-lab',expectedVersion:prior.version,
    reason:'Withdraw the source',action:'park',reportDigest:report.digest}).status,'decided');
  const successor=operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.test/second']});
  assert.equal(successor.status,'accepted');
  storage.close();
  const reopened=await Storage.open(run.storagePath); t.after(()=>reopened.close());
  const workspaces=new WorkspaceRegistry(reopened.db,'owner',{dataDirectory:join(run.root,'data'),now:run.config.now});
  workspaces.recoverLaunching();
  const restored=new Operations(reopened.db,new Governance(reopened,{now:run.config.now}),'owner',{...run.config,workspaces});
  assert.equal(restored.currentMaterial(result.draftId),false);
  const before=restored.overview().jobs.find(j=>j.draftId===result.draftId);
  const oldReports=()=>reopened.db.prepare(`SELECT count(*) AS n FROM department_reports
    WHERE json_extract(body,'$.causationId')=?`).get(result.draftId).n;
  const previousReports=oldReports();
  assert.equal(await restored.writeChosenDrafts(),false,'unavailable journal evidence cannot release the reviewer');
  assert.equal(workspaces.sessionForOperation(op).uses.find(u=>u.operationId===op).state,'unknown');
  terminal=true;
  clock.value+=61_000;
  assert.equal(await restored.checkUnknownDrafts(),true);
  assert.ok(observations>0,'the exit is proved for the exact old turn, not merely an idle process');
  assert.equal(workspaces.sessionForOperation(op).uses.find(u=>u.operationId===op).receipt.outcome,'failed');
  assert.equal(reopened.db.prepare('SELECT state FROM execution_attempts WHERE operation_id=?').get(op).state,'stopped');
  const after=restored.overview().jobs.find(j=>j.draftId===result.draftId);
  assert.equal(before.nativePhase,'unknown');
  assert.equal(after.nativePhase,null);
  assert.deepEqual({...after},{...before,nativePhase:null},'only the separately reported execution phase changes');
  assert.equal(oldReports(),previousReports,'only the physical receipt is settled');
  assert.equal(restored.overview().contentReviews.find(r=>r.reviewId===reviewId).state,'unknown');
  assert.equal(restored.overview().publications.length,0);
  assert.equal(await restored.writeChosenDrafts(),true);
  assert.equal(restored.overview().jobs.find(j=>j.draftId===successor.draftId).state,'complete');
  assert.equal(reviews,1,'the withdrawn draft is not resubmitted and the successor awaits Owner choice');
});

test('a late exact DSH review needs an unchanged Markdown package and pre-call project evidence', async t => {
  for (const mode of ['unchanged', 'legacy v1 baseline', 'Finder metadata', 'live Finder metadata', 'Finder non-file entry',
    'changed manuscript', 'changed project file', 'missing baseline', 'invalid late output', 'wrong late review', 'incomplete late output']) await t.test(mode, async t => {
    const finder = mode.endsWith('Finder metadata');
    const accepted = mode === 'unchanged' || mode === 'legacy v1 baseline' || finder;
    const checkpoint = { afterSeq: 3, promptDigest: 'a'.repeat(64) };
    let reviews = 0, finishedReport, oldInventoryDigest;
    const run = await setupWithOwnerReview(t, { workspaceRegistry: true, reviewer: {kind:'dsh',bin:'/fixture/dsh'},
      observeDshTurn: async (native, saved) => {
        assert.equal(native, 'late-reviewer'); assert.deepEqual(saved, checkpoint);
        return {state:'completed',text:finishedReport};
      },
      runReviewer: async (agent,prompt,_signal,_record,turn) => {
        reviews++; nativeReceipt(agent,turn,'late-reviewer'); turn.onDshTurn(checkpoint);
        const frozen = reviewPackage(prompt);
        finishedReport = mode === 'invalid late output' ? '抱歉，无法审阅这份稿件和信源。'.repeat(8)
          : mode === 'incomplete late output' ? incompleteReview(frozen,'没有访问到本轮来源。')
          : reviewResult(frozen,undefined,mode === 'wrong late review' ? {reviewId:'old-review-id'} : {});
        if (mode === 'legacy v1 baseline') {
          // Reconstruct the previous release's inventory for a genuinely versioned persisted fixture.
          const entries = [];
          const walk = async folder => {
            for (const entry of await readdir(folder, {withFileTypes:true})) {
              if (folder === turn.cwd && ['draft-history','.git','node_modules'].includes(entry.name)) continue;
              const path = join(folder,entry.name), st = await lstat(path);
              entries.push([relative(turn.cwd,path),[st.ino,st.mode,st.size,st.mtimeMs,st.ctimeMs].join(':')]);
              if (st.isDirectory()) await walk(path);
            }
          };
          await walk(turn.cwd);
          entries.sort(([a],[b])=>a < b ? -1 : a > b ? 1 : 0);
          oldInventoryDigest=createHash('sha256').update(JSON.stringify(entries)).digest('hex');
        }
        const article = run.operations.overview().drafts[0].directory;
        if (mode === 'Finder non-file entry') await mkdir(join(article, '.DS_Store'));
        if (mode === 'changed project file') await writeFile(join(article, 'stray-review-notes.md'), 'Unapproved edit');
        if (finder) {
          // An existing nested directory is restamped when Finder creates metadata beside a normal file.
          await writeFile(join(turn.cwd, 'fixture-notes', '.DS_Store'), 'nested finder metadata');
          await writeFile(join(turn.cwd, '.DS_Store'), 'new finder metadata');
        }
        if (mode === 'live Finder metadata') return finishedReport;
        throw new Error('DSH Desktop turn did not finish; its outcome needs checking');
      }});
    assert.equal(run.command('ActivateCharter',{purpose:'Read late draft review once',reportIntervalMs:60000}).verdict,'allow');
    assert.equal(run.command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}}).verdict,'allow');
    const root = run.config.workspaces.projectDirectory('wechat').path;
    if (finder) {
      await mkdir(join(root, 'fixture-notes'));
      await writeFile(join(root, 'fixture-notes', 'keep.md'), 'a monitored file');
      await writeFile(join(root, '.DS_Store'), 'old finder metadata');
    }
    const {draftId} = run.operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.com/source']});
    await run.operations.writeChosenDrafts();
    const db = run.storage.db;
    const getReview = () => db.prepare('SELECT state,result_json,review_id FROM content_reviews WHERE draft_id=?').get(draftId);
    if (mode === 'live Finder metadata') {
      assert.equal(getReview().state, 'passed');
      assert.equal(reviews,1);
      return;
    }
    assert.equal(getReview().state,'unknown');
    const prior = getReview().review_id;
    const op = 'operations-review:' + prior;
    const originalBlocker = db.prepare("SELECT report_id FROM department_reports WHERE json_extract(body,'$.causationId')=? AND json_extract(body,'$.kind')='blocked'").get(draftId);
    assert.ok(originalBlocker);
    const existing = run.config.workspaces.sessionForOperation(op);
    const priorStop = accepted || mode === 'changed manuscript';
    if (priorStop) {
      const stop = run.config.workspaces.reconcileSession(existing.sessionRef,{operationId:op,processStopped:true,evidence:'The local wait only concluded that the original process stopped.'});
      assert.equal(stop.status,'recorded');
    }
    if (mode === 'changed manuscript') await writeFile(join(run.operations.overview().drafts[0].directory,'final.md'),'# A later draft');
    if (mode === 'missing baseline' || mode === 'legacy v1 baseline') {
      const baseline = run.config.workspaces.artifacts({ sessionRef:existing.sessionRef })
        .find(item => item.operationId === op + ':dsh-review-workspace-before');
      assert.ok(baseline);
      if (mode === 'missing baseline') await rm(baseline.path);
      else {
        const bytes = Buffer.from(JSON.stringify({version:1,digest:oldInventoryDigest}));
        await writeFile(baseline.path,bytes);
        db.prepare('UPDATE workspace_artifacts SET digest=?,size=? WHERE id=?')
          .run(createHash('sha256').update(bytes).digest('hex'),bytes.length,baseline.id);
      }
    }
    db.prepare("UPDATE operations_drafts SET state='failed',detail='image_unscreenable' WHERE directive_id=?").run(draftId);
    assert.equal(await run.operations.checkUnknownDrafts(), mode !== 'changed manuscript');
    assert.equal(getReview().state,accepted ? 'passed' : 'unknown');
    if (accepted) {
      assert.equal(JSON.parse(getReview().result_json).report,JSON.parse(finishedReport).report);
      assert.ok(db.prepare('SELECT superseded_at FROM department_reports WHERE report_id=?').get(originalBlocker.report_id).superseded_at);
      assert.equal(db.prepare("SELECT count(*) AS n FROM department_reports WHERE fact_key=? AND superseded_at IS NULL")
        .get('late-editorial-review-' + prior).n,1);
    }
    if (!priorStop) {
      const result = JSON.parse(getReview().result_json);
      const invalid = ['invalid late output','wrong late review','incomplete late output'].includes(mode);
      assert.equal(result.reason, invalid ? (mode === 'incomplete late output' ? 'review_incomplete' : 'invalid_review_evidence')
        : 'late_review_read_only_unverified');
      if (invalid) assert.equal(result.raw,finishedReport);
      const reconciled = run.config.workspaces.sessionForOperation(op).uses.find(use => use.operationId === op);
      assert.equal(reconciled.receipt.outcome, 'failed', 'terminal is recorded, but the review is not accepted');
      assert.match(run.kernel.departmentReports('owner', 0).at(-1).summary, /不会自动重审或上传/);
    }
    assert.equal(getReview().review_id,prior);
    assert.equal(await run.operations.checkUnknownDrafts(),accepted,'repair only the same verified draft');
    assert.equal(db.prepare('SELECT state FROM operations_drafts WHERE directive_id=?').get(draftId).state,
      accepted ? 'written' : 'failed');
    assert.equal(await run.operations.checkUnknownDrafts(),false);
    assert.equal(await run.operations.writeChosenDrafts(),false);
    assert.equal(reviews,1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM operations_publications WHERE draft_id=? AND state<>'held'").get(draftId).n,0);
    assert.equal(await run.operations.publishApproved(),false);
  });
});

test('cancelling an upload preserves the exact operation and late callback does not mark it published',async t=>{
  for(const mode of ['unknown before cancel','callback late','decision replaced']) await t.test(mode, async t=>{
    let release, started;
    const wait=new Promise(resolve=>{release=resolve;});
    const entered=new Promise(resolve=>{started=resolve;});
    const run=await setup(t,{runWriter:async(_agent,dir)=>{
      await writeFile(join(dir,'final.md'),'# Cancellation fixture');
      await writeFile(join(dir,'final.wx.html'),'<p>Cancellation fixture.</p>');
      return '{"title":"Cancellation fixture"}';
    },runPublish:async()=>{
      if (mode==='unknown before cancel') throw new PublicationOutcomeUnknown('Lost remote response');
      started(); await wait;
      return {mediaId:'late-exact-media',images:0,accountId:fixturePublishAccount};
    }});
    const {operations,storage,kernel,choose}=run;
    storage.db.prepare("INSERT INTO hosts(owner_id,alias,label,note,added_at) VALUES ('owner','fixture','Fixture','',1)").run();
    assert.equal(operations.setPublishHost('wechat','fixture',fixturePublishAccount),'ok');
    const draft=operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.test/cancel']});
    await operations.writeChosenDrafts();
    const report=kernel.departmentReports('owner',0).at(-1);
    assert.equal(choose(report.reportId,'publish').verdict,'allow');
    const pending=operations.publishApproved();
    if(mode==='unknown before cancel') {
      await pending;
      assert.equal(operations.cancelDraft({draftId:draft.draftId}),true);
    }else{
      await entered;
      if (mode==='callback late') assert.equal(operations.cancelDraft({draftId:draft.draftId}),true);
      else storage.db.prepare("UPDATE operations_publications SET report_id='newer-unapproved',state='waiting' WHERE draft_id=?").run(draft.draftId);
      release(); await pending;
    }
    const lifecycle=operations.draftLifecycle(draft.draftId);
    assert.equal(lifecycle.publication.phase,mode==='decision replaced'?'awaiting_upload_approval':'upload_outcome_unknown');
    if (mode!=='decision replaced') assert.equal(lifecycle.pendingUploadCheck.reportId,report.reportId);
    if (mode!=='unknown before cancel') assert.deepEqual([lifecycle.lateUploadReceipt.reportId,lifecycle.lateUploadReceipt.mediaId],
      [report.reportId,'late-exact-media']);
    assert.equal(await operations.publishApproved(),false);
    if (mode==='decision replaced') {
      assert.equal(kernel.reportFromDepartment('owner',{reportId:'newer-unapproved',projectId:'wechat',department:'operations',
        factKey:'replacement-fixture',causationId:draft.draftId,kind:'decision',urgency:'now',createdAt:run.clock.value,
        summary:'Fixture replacing a local choice',evidenceRefs:[draft.draftId],decision:{recommendedOptionId:'hold',
          expiresAt:run.clock.value+60_000,safeDefault:'defer',options:[
          {id:'publish',label:'Push',cost:'Fixture',consequence:'Draft box only'},
          {id:'hold',label:'Hold',cost:'None',consequence:'Do not send'}]}}).status,'recorded');
      assert.equal(choose('newer-unapproved','publish').verdict,'allow');
      assert.equal(await operations.publishApproved(),true);
      assert.equal(operations.draftLifecycle(draft.draftId).publication.phase,'held');
      assert.equal(storage.db.prepare('SELECT COUNT(*) AS n FROM operations_upload_attempts').get().n,1);
    }
    assert.ok(!kernel.departmentReports('owner',0).some(item=>item.summary.includes('已推到公众号草稿箱')));
  });
});

test('a checkpointed DSH writer recovers its own package or releases the slot without rewriting', async t => {
  for (const mode of ['complete package','missing layout','different manuscript title','terminal without reply','invalid reply without files','native cancel without files','cancelled','cancelled typed failure','stale revision','stale source','revoked route','wrong prompt','wrong session','no terminal event']) await t.test(mode, async t => {
    const retained=['complete package','missing layout'].includes(mode);
    const cancelled=mode.startsWith('cancelled');
    const historical=['stale revision','stale source','revoked route'].includes(mode);
    const unknown=['wrong prompt','wrong session','no terminal event'].includes(mode);
    const retryable=mode==='invalid reply without files';
    const noManuscript=retryable||mode==='native cancel without files';
    const id='session-12345678-1234-4321-abcd-1234567890ab';
    const prompt='one sanitized writer request';
    const savedHome=process.env.DSH_HOME;
    let writes=0,reviews=0;
    const {operations,command,config,storage,root,storagePath,clock,kernel}=await setup(t,{disk:true,workspaceRegistry:true,
      writer:{kind:'dsh',bin:'/fixture/dsh'},
      runWriter:async (agent,directory,_prompt,_signal,_record,turn) => {
        writes++;
        if (writes > 1) {
          assert.equal(turn.sessionId,null,'an independent draft or bounded recovery starts in a fresh native session');
          nativeReceipt(agent,turn,'session-12345678-1234-4321-abcd-1234567890a'+(writes+10).toString(16));
          await writeFile(join(directory,'final.md'),'# Next draft');
          await writeFile(join(directory,'final.wx.html'),'<h1>Next draft</h1>');
          return '{"title":"Next draft"}';
        }
        nativeReceipt(agent,turn,id);
        turn.onDshTurn({afterSeq:3,promptDigest:createHash('sha256').update(prompt).digest('hex')});
        if (!noManuscript) await writeFile(join(directory,'final.md'), mode==='different manuscript title' ? '# Different version' : '# Retained result\n\nA bounded test.\n');
        if(!noManuscript && mode!=='missing layout')await writeFile(join(directory,'final.wx.html'),'<h1>Retained result</h1><p>A bounded test.</p>');
        throw new Error('DSH Desktop turn did not finish; its outcome needs checking');
      },
      runReviewer:async (_agent, reviewPrompt) => {
        reviews++;
        return reviewResult(reviewPackage(reviewPrompt));
      }});
    process.env.DSH_HOME=await mkdtemp(join(tmpdir(),'perpetua-writer-journal-'));
    const home=process.env.DSH_HOME;
    t.after(async()=>{if(savedHome===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=savedHome;await rm(home,{recursive:true,force:true});});
    assert.equal(command('ActivateCharter',{purpose:'Recover the draft without rewriting it',reportIntervalMs:60000}).verdict,'allow');
    assert.equal(command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}}).verdict,'allow');
    let startInput={projectId:'wechat',urls:['https://example.com/source']}, withdrawSource;
    if (mode==='stale source') {
      await mkdir(join(root,'lab'));
      assert.equal(command('CreateProject',{title:'实验室',workspace:join(root,'lab')},'lab').verdict,'allow');
      assert.equal(command('ActivateCharter',{purpose:'Prepare a real frozen source',reportIntervalMs:60000},'lab').verdict,'allow');
      assert.equal(command('RecordProjectDirective',{kind:'handover',payload:{department:'lab'}},'lab').verdict,'allow');
      const lab=new IdeaExploration(storage.db,kernel,{now:()=>clock.value,agentFor:()=>({kind:'codex',bin:'/fixture/codex'}),
        runAgent:async()=>JSON.stringify({summary:'Frozen finding',facts:[{claim:'Test finding',source:'test source'}],
          inferences:[],unknowns:[],counterEvidence:[],recommendation:{action:'park',reason:'Bounded result',
            nextStep:'None',estimatedUnits:0,stopCondition:'Report ready'}})});
      const capture=lab.capture('owner',{ideaId:'writer-source',text:'Test a source',messageId:'source-message'});
      const started=lab.start('owner',{requestId:'writer-source-run',ideaId:'writer-source',expectedVersion:capture.version,projectId:'lab',
        question:'Check the fixture',criteria:'One result',maxUnits:1,maxAttempts:1,deadline:clock.value+60000,reviewAt:clock.value+60000});
      assert.equal(started.status,'accepted');
      assert.equal(await lab.tick(),true);
      const tickets=new TicketIndex(storage.db,'owner',()=>clock.value);
      tickets.indexDepartmentRecords();
      startInput={projectId:'wechat',operationId:'bound-writer',research:[tickets.forRecord('exploration',started.explorationId).key]};
      withdrawSource=()=>{
        const idea=lab.detail('owner','writer-source');
        assert.equal(lab.decide('owner',{decisionId:'withdraw-test-source',ideaId:'writer-source',expectedVersion:idea.version,
          reason:'Withdraw this fixture source',action:'park',reportDigest:idea.reports[0].digest}).status,'decided');
      };
    }
    const first=operations.startDraftFromLinks(startInput);
    assert.equal(first.status,'accepted');
    const {draftId}=first;
    await operations.writeChosenDrafts();
    const landing=operations.draftLifecycle(draftId).draft.directory;
    const manuscript=()=>readFile(join(landing,'final.md'),'utf8');
    if (noManuscript) await assert.rejects(manuscript, {code:'ENOENT'});
    const original=noManuscript ? null : await manuscript();
    const useOf=(registry)=>registry.sessions({taskRef:'draft:'+draftId})[0].uses[0];
    const attemptOf=(db)=>db.prepare('SELECT state FROM execution_attempts WHERE operation_id=?').get(useOf(config.workspaces).operationId).state;
    assert.equal(operations.draftLifecycle(draftId).job.state,'blocked');
    assert.equal(useOf(config.workspaces).state,'unknown');
    assert.equal(attemptOf(storage.db),'unknown');
    const second = !retained && operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.com/next']});
    if (second) {
      assert.equal(second.status,'accepted');
      assert.equal(await operations.writeChosenDrafts(),false, 'while the original exit is unknown the shared directory stays fenced');
    }
    const folder=join(home,'sessions','fixture',id);
    await mkdir(folder,{recursive:true});
    const user=(seq,kind,text)=>({seq,type:'user/message',data:{role:'user',source:{kind},content:[{type:'text',text}]}});
    const frames=[{type:'session',id:mode==='wrong session' ? 'session-12345678-1234-4321-abcd-1234567890af' : id,version:4,seq:3},{seq:4,type:'turn/start',data:{turn:1}},
      user(5,'user',mode==='wrong prompt' ? 'a different request' : prompt),
      user(6,'subagent-settled','generated notice 1'),user(7,'subagent-settled','generated notice 2')];
    if (mode!=='terminal without reply')
      frames.push({seq:frames.length+3,type:'assistant/message',data:{turn:1,message:{role:'assistant',content:[{type:'text',text:noManuscript ? 'I could not finish the draft. No article was written.' : '{"title":"Retained result"}'}]}}});
    if (mode!=='no terminal event')
      frames.push({seq:frames.length+3,type:'turn/end',data:{turn:1,reason:mode==='cancelled typed failure'?{kind:'error',error:{code:'RATE_LIMIT',message:'one request at a time'}}:mode==='native cancel without files'?{kind:'cancelled'}:{kind:'completed'}}});
    await writeFile(join(folder,'session.v4.jsonl'),frames.map(frame=>JSON.stringify(frame)+'\n').join(''));
    if (cancelled) assert.equal(operations.cancelDraft({draftId}),true);
    if (mode==='stale revision') storage.db.prepare("UPDATE operations_draft_jobs SET revision=revision+1,reason='newer_revision' WHERE draft_id=?").run(draftId);
    if (mode==='revoked route') assert.equal(drainExecutionRoute(storage.db,'owner','editorial',draftId+':write',1,clock.value),true);
    withdrawSource?.();
    const savedJob=operations.draftLifecycle(draftId).job;
    clock.value += 60_001; // the periodic observer may already have checked before the terminal frame arrived
    assert.equal(await operations.checkUnknownDrafts(),!unknown);
    assert.equal(operations.draftLifecycle(draftId).draft.directory===landing,!retryable);
    if (historical) assert.deepEqual(operations.draftLifecycle(draftId).job,savedJob,'settlement cannot change the newer job or stale business status');
    if (cancelled) assert.equal(operations.draftLifecycle(draftId).job.cancellationState,'cancelled');
    if (noManuscript) await assert.rejects(manuscript, {code:'ENOENT'});
    else assert.equal(await manuscript(),original);
    const writerUse=useOf(config.workspaces);
    if (retained) {
      assert.equal(operations.draftLifecycle(draftId).job.stage,'review');
      assert.equal(writerUse.receipt.outcome,'completed');
      assert.ok(writerUse.receipt.outputRef);
      assert.equal(attemptOf(storage.db),'completed');
      assert.equal(await operations.writeChosenDrafts(),true);
      assert.deepEqual([writes,reviews],[1,0]);
      assert.equal(operations.draftStatus(draftId).status,'in_review');
    } else {
      assert.equal(writerUse.state,unknown?'unknown':'finished');
      assert.equal(attemptOf(storage.db),unknown?'unknown':'stopped');
      if (!unknown) assert.equal(writerUse.receipt.outcome,'failed');
      assert.deepEqual([writes,reviews],[1,0]);
      const op=writerUse.operationId;
      storage.close();
      const reopened=await Storage.open(storagePath);
      try {
        const workspaces=new WorkspaceRegistry(reopened.db,'owner',{dataDirectory:join(root,'data'),now:config.now});
        const restored=new Operations(reopened.db,new Governance(reopened,{now:config.now}),'owner',{...config,workspaces});
        assert.equal(await restored.checkUnknownDrafts(),false,'do not retry or re-settle the first draft after restart');
        assert.equal(restored.draftLifecycle(draftId).job.state,retryable?'pending':'blocked');
        assert.equal(restored.draftLifecycle(draftId).review,null);
        assert.equal(restored.draftLifecycle(draftId).publication,null);
        if (!unknown && !cancelled && !historical && !retryable) assert.match(restored.draftLifecycle(draftId).draft.statusNote,/已结束.*保留已有文件/);
        if (!unknown && mode!=='stale revision')
          assert.equal(reopened.db.prepare('SELECT exit_confirmed FROM operations_draft_assignments WHERE draft_id=?').get(draftId).exit_confirmed,1);
        assert.equal(await restored.writeChosenDrafts(),!unknown);
        assert.equal(restored.draftLifecycle(second.draftId).job.state,unknown?'pending':'complete');
        assert.equal(reopened.db.prepare('SELECT count(*) AS count FROM execution_attempts WHERE operation_id=?').get(op).count,1);
        if (retryable) {
          assert.equal(await restored.writeChosenDrafts(),false,'the delayed replay does not run early');
          clock.value+=16_000;
          assert.equal(await restored.writeChosenDrafts(),true);
          assert.equal(restored.draftLifecycle(draftId).job.state,'complete');
          await assert.rejects(manuscript,{code:'ENOENT'});
        }
        assert.equal(await restored.writeChosenDrafts(),false);
        assert.deepEqual([writes,reviews],retryable?[3,0]:unknown?[1,0]:[2,0]);
      } finally { reopened.close(); }
    }
  });
});


test('a returned DSH plan without a manuscript tries once, in a fresh session, on the same ticket', async t => {
  const starts=[];
  const run=await setup(t,{workspaceRegistry:true,writer:{kind:'dsh',bin:'/fixture/dsh'},runWriter:async (agent,dir,_prompt,_signal,_record,turn)=>{
    starts.push({dir,session:turn.sessionId});
    nativeReceipt(agent,turn,'session-12345678-1234-4321-abcd-1234567890b'+starts.length);
    await writeFile(join(dir,'plan.md'),'This is not a manuscript.');
    return 'I will write after collecting the sources.';
  }});
  assert.equal(run.command('ActivateCharter',{purpose:'Verify bounded retry',reportIntervalMs:60000}).verdict,'allow');
  assert.equal(run.command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}}).verdict,'allow');
  const {draftId}=run.operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.com/source']});
  assert.equal(await run.operations.writeChosenDrafts(),true);
  const queued=run.operations.draftLifecycle(draftId);
  assert.equal(queued.job.reason,'writer_recovery_queued');
  assert.equal(await run.operations.writeChosenDrafts(),false);
  run.clock.value+=16_000;
  assert.equal(await run.operations.writeChosenDrafts(),true);
  assert.deepEqual(starts.map(x=>x.session),[null,null]);
  assert.notEqual(starts[0].dir,starts[1].dir);
  assert.equal(await readFile(join(starts[0].dir,'plan.md'),'utf8'),'This is not a manuscript.');
  assert.equal(run.operations.draftLifecycle(draftId).job.reason,'writer_ended_without_verified_package');
  run.clock.value+=600_000;
  assert.equal(await run.operations.writeChosenDrafts(),false,'a second no-delivery must not loop');
  assert.equal(run.operations.overview().drafts.length,1);
  assert.equal(run.operations.overview().publications.length,0);
});

test('a retained draft.md is manuscript work and prevents bounded DSH recovery', async t => {
  let writers=0;
  const run=await setup(t,{workspaceRegistry:true,writer:{kind:'dsh',bin:'/fixture/dsh'},
    runWriter:async (agent,dir,_prompt,_signal,_record,turn)=>{
      writers++;
      nativeReceipt(agent,turn,'session-12345678-1234-4321-abcd-1234567890cc');
      await writeFile(join(dir,'draft.md'),'# Partial article');
      return 'The manuscript is not ready.';
    }});
  assert.equal(run.command('ActivateCharter',{purpose:'Preserve partially written manuscripts',reportIntervalMs:60000}).verdict,'allow');
  assert.equal(run.command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}}).verdict,'allow');
  const {draftId}=run.operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.com/source']});
  const previous=run.operations.draftLifecycle(draftId).draft.directory;
  assert.equal(await run.operations.writeChosenDrafts(),true);
  assert.equal(run.operations.draftLifecycle(draftId).job.reason,'writer_ended_without_verified_package');
  run.clock.value+=16_000;
  assert.equal(await run.operations.writeChosenDrafts(),false);
  assert.equal(writers,1);
  const lifecycle=run.operations.draftLifecycle(draftId);
  assert.equal(lifecycle.draft.directory,previous);
  assert.equal(await readFile(join(previous,'draft.md'),'utf8'),'# Partial article');
  assert.equal(lifecycle.review,null);
  assert.equal(lifecycle.publication,null);
});

test('recovery after restart holds a late original manuscript instead of spending another writer call', async t => {
  for (const filename of ['final.md','draft.md']) await t.test(filename, async t => {
    let writers=0;
    const run=await setup(t,{disk:true,workspaceRegistry:true,writer:{kind:'dsh',bin:'/fixture/dsh'},
      runWriter:async (agent,_dir,_prompt,_signal,_record,turn)=>{
        writers++;
        nativeReceipt(agent,turn,'session-12345678-1234-4321-abcd-1234567890cc');
        return 'The manuscript is not ready.';
      }});
    assert.equal(run.command('ActivateCharter',{purpose:'Verify recovery last-mile guard',reportIntervalMs:60000}).verdict,'allow');
    assert.equal(run.command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}}).verdict,'allow');
    const {draftId}=run.operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.com/source']});
    const previous=run.operations.draftLifecycle(draftId).draft.directory;
    assert.equal(await run.operations.writeChosenDrafts(),true);
    assert.equal(run.operations.draftLifecycle(draftId).job.reason,'writer_recovery_queued');
    run.storage.close();
    const db=await Storage.open(run.storagePath); t.after(()=>db.close());
    const registry=new WorkspaceRegistry(db.db,'owner',{dataDirectory:join(run.root,'data'),now:run.config.now});
    const restored=new Operations(db.db,new Governance(db,{now:run.config.now}),'owner',{...run.config,workspaces:registry});
    await writeFile(join(previous,filename),'# Late material');
    run.clock.value+=16_000;
    assert.equal(await restored.writeChosenDrafts(),true);
    assert.equal(await restored.writeChosenDrafts(),false);
    assert.equal(writers,1);
    const lifecycle=restored.draftLifecycle(draftId);
    assert.equal(lifecycle.job.reason,'writer_ended_without_verified_package');
    assert.equal(lifecycle.draft.directory,previous,'the visible ticket points to the copy that appeared');
    assert.equal(await readFile(join(previous,filename),'utf8'),'# Late material');
    assert.equal(lifecycle.review,null);
    assert.equal(lifecycle.publication,null);
  });
});

test('a changed account on the same host invalidates the captured approval and first upload sends the explicitly approved account', async t => {
  const second = 'wx0000000000000002', incoming = [];
  const run = await setup(t, {runWriter:async (_agent,dir)=>{
    await writeFile(join(dir,'final.md'),'# 目标绑定测试');
    await writeFile(join(dir,'final.wx.html'),'<p>只验证本地替身。</p>');
    return '{"title":"目标绑定测试"}';
  },runPublish:async (_host,_dir,input)=>{
    incoming.push(input.expectedAccountId);
    return {mediaId:'second-account-fixture',accountId:input.expectedAccountId,images:0};
  }});
  const {operations,storage,kernel,choose}=run;
  storage.db.prepare("INSERT INTO hosts(owner_id,alias,label,note,added_at) VALUES ('owner','fixture','本地替身','',1)").run();
  assert.equal(operations.setPublishHost('wechat','fixture'),'ok');
  const started = operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.test/source']});
  assert.equal(await operations.writeChosenDrafts(),true);
  const latest=()=>kernel.departmentReports('owner',0).at(-1);
  assert.equal(choose(latest().reportId,'publish').verdict,'allow');
  assert.equal(await operations.publishApproved(),true);
  assert.deepEqual(incoming,[],'a host alias alone cannot authorize I/O');
  assert.equal(operations.setPublishHost('wechat','fixture',fixturePublishAccount),'ok');
  assert.equal(choose(latest().reportId,'publish').verdict,'allow');
  assert.equal(await operations.publishApproved(),true);
  const oldDecision=latest();
  assert.equal(choose(oldDecision.reportId,'publish').verdict,'allow');
  assert.equal(operations.setPublishHost('wechat','fixture',second),'ok');
  assert.equal(await operations.publishApproved(),true);
  assert.deepEqual(incoming,[],'an old account approval cannot write to a newly bound account');
  assert.notEqual(latest().reportId,oldDecision.reportId);
  assert.match(latest().decision.options[0].cost,new RegExp(second));
  assert.equal(choose(latest().reportId,'publish').verdict,'allow');
  assert.equal(await operations.publishApproved(),true);
  assert.deepEqual(incoming,[second]);
  assert.equal(operations.draftLifecycle(started.draftId).publication.phase,'draft_uploaded');
  assert.equal(operations.draftLifecycle(started.draftId).publication.publicArticle,null);
});

for (const terminal of ['completed','idle']) for (const pollB of [true,false]) test('legacy prep preserves a prior review footprint until ' + terminal + ' (poll competitor: ' + pollB + ')', async t => {
  let release,entered, aReply;
  const started = new Promise(res => {entered=res});
  const gate = new Promise(res => {release=res});
  const calls=[];
  let cert=false;
  const checkpoint={afterSeq:3,promptDigest:'a'.repeat(64)};
  const run = await setup(t,{disk:true,workspaceRegistry:true,reviewer:{kind:'dsh',bin:'/fixture/dsh'},
    observeDshTurn:async native=>cert && native==='fixture-a-review' ? terminal==='idle' ? {state:'idle'} : {state:'completed',text:aReply} : undefined,
    runWriter:async (agent,dir,prompt,_signal,_record,turn)=>{
      const name=prompt.includes('first-draft')?'A':'B'; calls.push('write '+name);
      nativeReceipt(agent,turn,'fixture-writer-'+name);
      await writeFile(join(dir,'final.md'),'# '+name);
      return JSON.stringify({title:name});
    },
    runReviewer:async (agent,prompt,_signal,_record,turn)=>{
      const frozen=reviewPackage(prompt); const name=frozen.title; calls.push('review '+name);
      nativeReceipt(agent,turn,'fixture-'+name.toLowerCase()+'-review');
      if(name==='A'){turn.onDshTurn(checkpoint); aReply=reviewResult(frozen); entered(); await gate; throw new Error('DSH Desktop turn did not finish; its outcome needs checking');}
      return reviewResult(frozen);
    }});
  assert.equal(run.command('ActivateCharter',{purpose:'Fixture',reportIntervalMs:60000}).verdict,'allow');
  assert.equal(run.command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}}).verdict,'allow');
  const {operations,storage}=run;
  const statExists=p=>import('node:fs/promises').then(x=>x.stat(p)).then(()=>true,()=>false);
  const a=operations.startDraftFromLinks({projectId:'wechat',operationId:'first-draft',urls:['https://example.com/first-draft'],title:'A'});
  const b=operations.startDraftFromLinks({projectId:'wechat',operationId:'second-draft',urls:['https://example.com/second-draft'],title:'B'});
  assert.equal(a.status,'accepted'); assert.equal(b.status,'accepted');
  assert.equal(await operations.writeChosenDrafts(),true);
  assert.deepEqual(calls,['write A']);
  assert.equal((await operations.requestReview({draftId:a.draftId})).status,'queued');
  const active=operations.writeChosenDrafts();
  await Promise.race([started,active.then(()=>assert.fail('A never started: '+JSON.stringify({calls,job:operations.draftLifecycle(a.draftId)?.job})))]);
  try {
    assert.equal(await operations.writeChosenDrafts(),false,'active A monopolizes the legacy worker');
    assert.deepEqual(calls,['write A','review A']);
  } finally {release(); await active;}
  const aReview=storage.db.prepare('SELECT state,review_id FROM content_reviews WHERE draft_id=?').get(a.draftId);
  assert.equal(aReview.state,'unknown');
  const aSession=run.config.workspaces.sessionForOperation('operations-review:'+aReview.review_id);
  assert.equal(aSession.cwd,run.config.workspaces.projectDirectory('wechat').path);
  const evidence=storage.db.prepare('SELECT state,resources FROM execution_attempts WHERE operation_id=?').get('operations-review:'+aReview.review_id);
  assert.equal(evidence.state,'unknown');
  assert.equal(JSON.parse(evidence.resources).find(x=>x.kind==='write_path').key,aSession.cwd);
  const bDirectory=operations.draftLifecycle(b.draftId).draft.directory;
  assert.equal(await statExists(bDirectory),false,'B directory absent before scheduler polling');
  if(pollB) await operations.writeChosenDrafts();
  assert.equal(await statExists(bDirectory),false,'the controller must not create B files before the shared footprint is safe');
  assert.deepEqual(calls,['write A','review A'],'unknown A durably fences B even though the worker has returned');
  const bJob=storage.db.prepare('SELECT state,reason,retry_at FROM operations_draft_jobs WHERE draft_id=?').get(b.draftId);
  assert.equal(bJob.state,'pending');
  cert=true; run.clock.value+=65_000;
  assert.equal(await operations.checkUnknownDrafts(),true);
  const outcome=storage.db.prepare('SELECT state,result_json FROM content_reviews WHERE review_id=?').get(aReview.review_id);
  assert.equal(outcome.state,terminal==='idle'?'unknown':'passed');
  if (terminal==='idle') {
    const oldJob=storage.db.prepare('SELECT state,reason FROM operations_draft_jobs WHERE draft_id=?').get(a.draftId);
    assert.equal(oldJob.state,'blocked');
    assert.match(oldJob.reason,/没拿到可用的审稿结果/);
    const oldUse=storage.db.prepare('SELECT state,receipt FROM workspace_session_uses WHERE operation_id=?').get('operations-review:'+aReview.review_id);
    assert.equal(oldUse.state,'finished');
    assert.equal(JSON.parse(oldUse.receipt).outcome,'failed');
    assert.equal(storage.db.prepare('SELECT state FROM execution_attempts WHERE operation_id=?').get('operations-review:'+aReview.review_id).state,'stopped');
  }
  assert.equal(await operations.writeChosenDrafts(),true);
  assert.deepEqual(calls,['write A','review A','write B'],'same operation settles A, then B proceeds without replaying A');
});

test('retired editorial endpoints are gone; archived trial jobs do not fall through to the standard writer',async t=>{
  let writes=0;
  const run=await setup(t,{writer:{kind:'codex',bin:'fixture'},runWriter:async()=>{writes++;throw new Error('unexpected writer');}});
  assert.equal(run.command('ActivateCharter',{purpose:'Retired lane compatibility',reportIntervalMs:60000}).verdict,'allow');
  assert.equal(run.command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}}).verdict,'allow');
  const old=run.operations.startDraftFromLinks({projectId:'wechat',operationId:'historical-probe',urls:['https://example.com/old']});
  assert.equal(old.status,'accepted');
  run.storage.db.prepare("UPDATE operations_draft_jobs SET execution_lane='pika' WHERE draft_id=?").run(old.draftId);
  const control=controlServer(run.kernel,{ownerId:'owner',token:'retired-lane-fixture',operations:run.operations});
  control.listen(0,'127.0.0.1');await once(control,'listening');t.after(()=>new Promise(resolve=>control.close(resolve)));
  const base='http://127.0.0.1:'+control.address().port;
  for (const path of ['/v1/operations/pika/drafts','/v1/operations/pika/lane']) {
    const response=await fetch(base+path,{method:'POST',headers:{Authorization:'Bearer retired-lane-fixture','Content-Type':'application/json'},body:'{}'});
    assert.equal(response.status,404);
  }
  assert.equal((await run.operations.writeChosenDrafts()),false);
  assert.equal(writes,0);
  const archived=run.operations.draftLifecycle(old.draftId);
  assert.equal(archived.job.executionStatus,'retired');
  assert.equal(archived.draft.status,'blocked');
  assert.match(archived.draft.statusNote,/旧试点已停用/);
  assert.equal(run.operations.retryDraft(old.draftId,true),false);
  assert.equal(run.operations.reviseDraft({draftId:old.draftId,note:'do not launch'}),false);
  assert.equal(run.storage.db.prepare('SELECT count(*) AS n FROM operations_draft_jobs').get().n,1);
  const ordinary=run.operations.startDraftFromLinks({projectId:'wechat',operationId:'standard-direct-intake',urls:['https://example.com/current']});
  assert.equal(ordinary.status,'accepted');
  assert.equal(run.operations.draftLifecycle(ordinary.draftId).job.executionLane,'legacy');
});

test('only unresolved archived trial claims fence the ordinary writer',async t=>{
  const run=await setup(t);
  assert.equal(run.command('ActivateCharter',{purpose:'Retired lane check',reportIntervalMs:60_000}).verdict,'allow');
  assert.equal(run.command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}}).verdict,'allow');
  const old=run.operations.startDraftFromLinks({projectId:'wechat',operationId:'archived',urls:['https://example.com/old']});
  const fresh=run.operations.startDraftFromLinks({projectId:'wechat',operationId:'current',urls:['https://example.com/new']});
  assert.equal(old.status,'accepted');assert.equal(fresh.status,'accepted');
  const row=run.storage.db.prepare('SELECT directory FROM operations_drafts WHERE directive_id=?').get(fresh.draftId);
  const retiredPath=join(dirname(row.directory),'archived-candidate');
  const db=run.storage.db;
  db.prepare("UPDATE operations_draft_jobs SET execution_lane='pika',pika_claim_id='retired-claim',pika_scope=? WHERE draft_id=?")
    .run(retiredPath,old.draftId);
  db.prepare(`INSERT INTO operations_pika_attempts(owner_id,draft_id,route_epoch,revision,stage,operation_id,claim_id,state,created_at)
    VALUES('owner',?,1,0,'write','retired-op','retired-claim','discarded',1)`).run(old.draftId);
  const set=db.prepare('UPDATE operations_pika_attempts SET state=?,launched_at=?,finished_at=? WHERE operation_id=?');
  assert.equal(run.operations.eligibleJob(),undefined,'terminal label without a durable finish is insufficient');
  set.run('discarded',2,3,'retired-op');
  assert.equal(run.operations.eligibleJob()?.draft_id,fresh.draftId);
  for(const safe of ['claimed','not_started']){
    set.run(safe,null,null,'retired-op');
    assert.equal(run.operations.eligibleJob()?.draft_id,fresh.draftId);
  }
  for(const unsafe of ['unknown','launch_committed']){
    set.run(unsafe,2,null,'retired-op');
    assert.equal(run.operations.eligibleJob(),undefined);
  }
  set.run('discarded',2,3,'retired-op');
  db.prepare("UPDATE operations_draft_jobs SET route_epoch=2 WHERE draft_id=?").run(old.draftId);
  assert.equal(run.operations.eligibleJob(),undefined,'a different route cannot prove this claim exited');
  assert.equal(db.prepare("SELECT count(*) AS n FROM operations_pika_attempts").get().n,1,'checking never erases history');
});

test('editorial point status waits for distinct writer and reviewer native activity', {timeout:15_000},async t=>{
  const gate=()=>{
    let enter,exit;
    const entered=new Promise(resolve=>{enter=resolve;});
    const leave=new Promise(resolve=>{exit=resolve;});
    return {enter,exit,entered,leave};
  };
  const writer=gate(),writerDone=gate(),reviewer=gate(),reviewerDone=gate();
  const options={workspaceRegistry:true,writer:{kind:'dsh',bin:'/fixture/dsh'},reviewer:{kind:'dsh',bin:'/fixture/dsh'}};
  const waiting=async (agent,turn,stage,stageDone,id)=>{
    nativeReceipt(agent,turn,id);
    turn.onDshTurn?.({afterSeq:8,promptDigest:createHash('sha256').update(id).digest('hex')});
    stage.enter();await stage.leave;
    turn.onStarted?.();stageDone.enter();await stageDone.leave;
  };
  const f=await setup(t,{...options,
    runWriter:async(agent,directory,_prompt,_signal,_record,turn)=>{
      await waiting(agent,turn,writer,writerDone,'ops-writer');
      await writeFile(join(directory,'final.md'),'# Article\n\nCurrent material.\n');
      return '{"title":"Article"}';
    },
    runReviewer:async(agent,prompt,_signal,_record,turn)=>{
      await waiting(agent,turn,reviewer,reviewerDone,'ops-reviewer');
      return reviewResult(reviewPackage(prompt));
    },
  });
  assert.equal(f.command('ActivateCharter',{purpose:'Editorial activity fixture',reportIntervalMs:60_000}).verdict,'allow');
  assert.equal(f.command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}}).verdict,'allow');
  const draft=f.operations.startDraftFromLinks({projectId:'wechat',operationId:'exact-editorial-activity',
    title:'Exact editorial activity',urls:[],note:'This is fixture-first firsthand material.'});
  assert.equal(draft.status,'accepted',draft.reason);
  const step=()=>f.operations.writeChosenDrafts(undefined,{separateRecoveryAndReview:true});
  const phase=()=>f.operations.draftStatus(draft.draftId);
  let writing,reviewing;
  try {
    writing=step();
    await Promise.race([writer.entered, writing.then(()=>assert.fail(f.operations.draftLifecycle(draft.draftId)?.job?.reason??'Writer did not enter'))]);
    assert.deepEqual([phase().status,phase().statusNote],['todo','已登记启动，等执行器确认']);
    writer.exit();await writerDone.entered;
    assert.deepEqual([phase().status,phase().statusNote],['in_progress','写稿']);
    writerDone.exit();await writing;
    assert.deepEqual([phase().status,phase().statusNote],['in_review','写好了，等你看稿']);
    assert.equal(await step(),true);
    const review=await f.operations.requestReview({draftId:draft.draftId});
    assert.equal(review.status,'queued');
    reviewing=step();
    await Promise.race([reviewer.entered, reviewing.then(()=>assert.fail(f.operations.draftLifecycle(draft.draftId)?.job?.reason??'Reviewer did not enter'))]);
    assert.deepEqual([phase().status,phase().statusNote],['todo','已登记启动，等执行器确认']);
    reviewer.exit();await reviewerDone.entered;
    assert.deepEqual([phase().status,phase().statusNote],['in_progress','审稿']);
  } finally {
    writer.exit();writerDone.exit();reviewer.exit();reviewerDone.exit();
    await Promise.allSettled([writing,reviewing]);
  }
});

test('Markdown-only delivery opens without rendering, and preview/preparation leave uploading to a separate choice', async t => {
  const draftText = '# 样稿\n\n导语。\n\n## 第一节\n\n1. 正文。\n\n| 项 | 值 |\n| --- | --- |\n| 苹果 | 一 |\n';
  let uploads = 0, writes = 0, reviews = 0;
  const { operations, kernel, choose, storage } = await setup(t, {
    runWriter: async (_agent, directory, prompt) => {
      writes++;
      assert.doesNotMatch(prompt, /final\.wx\.html|inspect-wechat-layout\.js/);
      await writeFile(join(directory, 'final.md'), draftText);
      return '{"title":"样稿"}';
    },
    runReviewer: async () => { reviews++; throw new Error('unexpected model review'); },
    runPublish: async () => { uploads++; return { mediaId:'draft-fixture', images:0, accountId:fixturePublishAccount }; },
  });
  storage.db.prepare("INSERT INTO hosts(owner_id,alias,label,note,added_at) VALUES ('owner','test','Test','',1)").run();
  operations.setPublishHost('wechat', 'test', fixturePublishAccount);
  const { draftId } = operations.startDraftFromLinks({ projectId:'wechat', title:'样稿', note:'我是作者，这篇写我的口述经验。', urls: [] });
  assert.equal(await operations.writeChosenDrafts(), true);
  const draft = operations.draftLifecycle(draftId).draft;
  const path = join(draft.directory,'final.wx.html');
  assert.equal(draft.status,'in_review');
  await assert.rejects(readFile(path),{ code:'ENOENT' });
  const report = () => kernel.departmentReports('owner',0).filter(item => item.decision?.options?.some(option => ['prepare_layout','publish'].includes(option.id))).at(-1);
  const written = report();
  assert.ok(written.decision.options.some(option => option.id === 'prepare_layout'));
  assert.ok(!written.decision.options.some(option => option.id === 'publish'));
  const server = controlServer(kernel,{ ownerId:'owner', token:'fixture-layout', operations });
  server.listen(0,'127.0.0.1'); await once(server,'listening'); t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/v1/operations/drafts/' + draftId;
  const auth = { Authorization:'Bearer fixture-layout' };
  assert.equal((await (await fetch(url+'/article',{headers:auth})).json()).layout, null);
  await assert.rejects(readFile(path),{ code:'ENOENT' },'the ordinary article read is side-effect-free');
  assert.equal((await fetch(url+'/layout',{method:'POST'})).status,401);
  const preview = await fetch(url+'/layout',{method:'POST',headers:auth});
  assert.equal(preview.status,200);
  const shown = await preview.json();
  assert.match(shown.layout,/第一节/);
  assert.match(shown.layout,/<table/);
  assert.equal(shown.text,draftText);
  assert.equal(uploads,0);
  assert.equal(choose(written.reportId,'prepare_layout').verdict,'allow','preview does not invalidate the unchanged Markdown handoff');
  assert.equal(await operations.publishApproved(),true);
  assert.equal(uploads,0,'layout preparation is not permission to upload');
  assert.equal(await operations.writeChosenDrafts(),true);
  const ready = report();
  assert.notEqual(ready.reportId,written.reportId);
  assert.ok(ready.decision.options.some(option => option.id === 'publish'));
  assert.equal(choose(ready.reportId,'publish').verdict,'allow');
  assert.equal(await operations.publishApproved(),true);
  assert.deepEqual([writes,reviews,uploads],[1,0,1]);
  assert.equal(await readFile(join(draft.directory,'final.md'),'utf8'),draftText);
});

test('retrying a revision that changed nothing starts a new revision attempt instead of replaying the old one', async t => {
  let writeCalls = 0;
  const run = await setupWithOwnerReview(t, { runWriter: async (_agent, directory) => {
    writeCalls++;
    // The second call is the revision: the writer answers but leaves the files exactly as they were.
    if (writeCalls !== 2) {
      await writeFile(join(directory, 'final.md'), '# 受控稿件\n\n正文版本 ' + writeCalls);
      await writeFile(join(directory, 'final.wx.html'), '<p>正文版本 ' + writeCalls + '</p>');
    }
    return '{"title":"受控稿件"}';
  } });
  run.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
  run.choose((await run.operations.topicRound('wechat')).report.reportId, 'topic-1');
  assert.equal(await run.operations.writeChosenDrafts(), true);
  const draftId = run.operations.overview().drafts[0].directiveId;
  assert.equal(run.operations.reviseDraft({ draftId, note: '删掉没有出处的数字' }), true);
  await run.operations.writeChosenDrafts();
  const unchanged = run.operations.overview().jobs[0];
  assert.deepEqual([unchanged.stage, unchanged.state, unchanged.reason, unchanged.revision], ['write', 'blocked', 'revision_unchanged', 1]);
  assert.match(run.operations.overview().drafts[0].statusNote, /改稿没有改出新版/);
  assert.equal(run.operations.retryDraft(draftId, true), true);
  const retried = run.operations.overview().jobs[0];
  assert.deepEqual([retried.state, retried.revision], ['pending', 2], 'a fresh revision attempt, not a replay of revision 1');
  await run.operations.writeChosenDrafts();
  assert.equal(writeCalls, 3, 'the writer really ran again');
});

test('a rewrite folder keeps the article name and numbers the attempt', () => {
  const taken = new Set(['/p/drafts/2026-12-11-owner-ec2ddd61-retry-1']);
  assert.equal(retryDirectory('/p/drafts/2026-12-11-owner-ec2ddd61', path => taken.has(path)), '/p/drafts/2026-12-11-owner-ec2ddd61-retry-2');
  assert.equal(retryDirectory('/p/drafts/2026-12-11-owner-ec2ddd61-retry-2', () => false), '/p/drafts/2026-12-11-owner-ec2ddd61-retry-3',
    'an earlier attempt removed while empty is never reused');
  assert.equal(retryDirectory('/p/drafts/retry-6d32385c-4dac-459d-8da3-6eae9f9e8150', () => false), '/p/drafts/draft-retry-1');
  assert.ok(isRetryDirectory('2026-12-11-owner-ec2ddd61-retry-3') && isRetryDirectory('retry-6d32385c-4dac'));
  assert.ok(!isRetryDirectory('2026-12-11-owner-ec2ddd61'));
});

test('channel draft HTTP action is owner-approved, version-bound, isolated from WeChat and deduped', async t => {
  const { root, kernel, operations } = await setup(t, { reviewer: null });
  const oldBin = process.env.PERPETUA_WECHATSYNC_BIN;
  t.after(() => oldBin === undefined ? delete process.env.PERPETUA_WECHATSYNC_BIN : process.env.PERPETUA_WECHATSYNC_BIN = oldBin);
  const bin=join(root,'wechatsync-fixture'), log=join(root,'channel-calls');
  process.env.PERPETUA_WECHATSYNC_BIN=bin;
  process.env.PERPETUA_CHANNEL_FIXTURE_SECRET='never pass other daemon credentials';
  t.after(() => delete process.env.PERPETUA_CHANNEL_FIXTURE_SECRET);
  await writeFile(bin, '#!' + process.execPath + '\n' + `
    const fs=require('node:fs'), p=require('node:path');
    if (process.env.PERPETUA_CHANNEL_FIXTURE_SECRET) process.exit(6);
    const a=process.argv.slice(2);
    if(a[0]==='auth') { console.log(JSON.stringify({isAuthenticated:true,username:'fixture'})); process.exit(0); }
    const platform=a[a.indexOf('-p')+1];
    if (a[0]!=='sync' || !a.includes('--json') || a.includes('--publish')) process.exit(3);
    const source=fs.readFileSync(a[1],'utf8');
    if (!source.includes('shots/photo.png') || fs.readFileSync(p.join(p.dirname(a[1]),'shots/photo.png'),'utf8')!=='fixture-image'
      || fs.existsSync(p.join(p.dirname(a[1]),'sources'))) process.exit(4);
    fs.appendFileSync(${JSON.stringify(log)},platform+'\\n');
    if(platform==='zhihu') { console.log('transport disconnected'); process.exit(1); }
    if(platform==='xiaohongshu' && [...a[a.indexOf('-t')+1]].length>20) process.exit(5);
    const postUrl=platform==='juejin'?'https://juejin.cn/editor/drafts/123':'https://creator.xiaohongshu.com/publish/publish?draftId=456';
    if (source.includes('<img src="logo.svg">')) console.log('  \x1b[33m⚠ 跳过: logo.svg (文件不存在或格式不支持)\x1b[39m');
    console.log(platform==='xiaohongshu'?'  ✗ 失败: shots/photo.png - fixture CDN failure':'  ✓ 上传: shots/photo.png');
    console.log(JSON.stringify({success:true,results:[{platform,success:true,draftOnly:true,postUrl}]},null,2));
  `,{mode:0o700});
  const started=operations.startDraftFromLinks({projectId:'wechat',note:'写一篇测试文章',urls:[]});
  assert.equal(started.status,'accepted');
  assert.equal(await operations.writeChosenDrafts(),true);
  const draftId=started.draftId, {directory}=operations.overview().drafts[0];
  const final=join(directory,'final.md');
  const article='# 这是一篇足够长的稿件标题，用来测试小红书长文标题显示和确认\n\n![示意](shots/photo.png)\n\n```html\n<img src="logo.svg">\n```\n';
  await mkdir(join(directory,'shots'),{recursive:true});
  await writeFile(join(directory,'shots/photo.png'),'fixture-image');
  await writeFile(final,article);
  const token='channel-test', server=controlServer(kernel,{ownerId:'owner',token,operations});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const address='http://127.0.0.1:'+server.address().port+'/v1/operations/drafts/'+draftId;
  const call=(path,body,authenticated=true)=>fetch(address+path,{method:body?'POST':'GET',headers:{
    ...(authenticated?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{})
  },...(body?{body:JSON.stringify(body)}:{})});
  const route='/channel-drafts';
  const preview=async platform=>{
    const r=await call(route+'?platform='+platform);
    assert.equal(r.status,200);
    return { platform,...await r.json() };
  };
  const save=({platform,digest,revision})=>call(route,{platform,digest,revision});
  assert.equal((await call(route+'?platform=juejin',null,false)).status,401);
  assert.equal((await call(route+'?platform=weixin')).status,400);
  const originalWechat=(await (await call('/lifecycle')).json()).publication;
  const stale=await preview('juejin');
  await writeFile(join(directory,'shots/photo.png'),'changed-image');
  assert.equal((await save(stale)).status,409);
  await writeFile(join(directory,'shots/photo.png'),'fixture-image');
  const jj=await preview('juejin'), xhs=await preview('xiaohongshu'), zh=await preview('zhihu');
  assert.equal([...xhs.title].length,20);
  assert.equal((await save(jj)).status,200);
  assert.equal((await save(jj)).status,200);
  assert.equal((await save(xhs)).status,200);
  assert.equal((await save(zh)).status,409);
  assert.equal((await save(zh)).status,409);
  assert.deepEqual((await readFile(log,'utf8')).trim().split('\n'),['juejin','xiaohongshu','zhihu']);
  const view=await (await call('/lifecycle')).json();
  assert.deepEqual(Object.fromEntries(view.channelDrafts.map(r=>[r.platform,r.state])),{
    juejin:'saved',zhihu:'pending_receipt',xiaohongshu:'saved'
  });
  assert.equal(view.channelDrafts.find(x=>x.platform==='xiaohongshu').imageWarning,1);
  assert.equal(view.channelDrafts.find(x=>x.platform==='juejin').imageWarning,0,'a skipped code example is not a missing picture');
  assert.equal(view.channelDraftSyncing,null);
  const unknown = view.channelDrafts.find(x=>x.platform==='zhihu');
  const reconcile=body=>call(route+'/reconcile',body);
  assert.equal((await reconcile({ attemptId:unknown.attemptId,outcome:'not_saved',checkedRemoteAndStopped:false })).status,400);
  assert.equal((await reconcile({ attemptId:unknown.attemptId,outcome:'not_saved',checkedRemoteAndStopped:true })).status,200);
  assert.equal((await reconcile({ attemptId:unknown.attemptId,outcome:'not_saved',checkedRemoteAndStopped:true })).status,409);
  assert.equal((await save(zh)).status,409,'a fresh approval may try again after a no-effect check');
  const following = (await (await call('/lifecycle')).json()).channelDrafts.find(x=>x.platform==='zhihu' && x.state==='pending_receipt');
  assert.notEqual(following.attemptId,unknown.attemptId);
  assert.equal((await reconcile({ attemptId:following.attemptId,outcome:'owner_verified',checkedRemoteAndStopped:true })).status,200);
  assert.equal((await save(zh)).status,200,'an existing verified draft does not write again');
  assert.deepEqual((await readFile(log,'utf8')).trim().split('\n'),['juejin','xiaohongshu','zhihu','zhihu']);
  assert.ok(originalWechat);
  assert.deepEqual(view.publication,originalWechat);
  await writeFile(final,article+'\n![escape](../../outside.png)\n');
  assert.equal((await call(route+'?platform=juejin')).status,409);
});

test('internal draft id accepts edits after writing before a delayed local handoff',async t=>{
  const {operations,storage}=await setup(t);
  const {draftId}=operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.test/finished'],title:'Draft'});
  await operations.writeChosenDrafts(undefined,{separateRecoveryAndReview:true});
  const db=storage.db;
  db.prepare("UPDATE operations_draft_jobs SET stage='review',state='pending',reason='writer_handoff' WHERE draft_id=?").run(draftId);
  assert.equal(operations.reviseDraft({draftId,note:'只改标题'}),true);
  assert.equal(operations.reviseDraft({draftId,note:'只改标题'}),false);
});

test('source rewrite via control creates a fresh writer context, preserves old files and never uses the old review', async t => {
  const writes = [];
  const run = await setupWithOwnerReview(t, { workspaceRegistry: true, runWriter: async (agent, directory, prompt, _signal, _record, turn) => {
    const index = writes.length;
    writes.push({ directory, prompt, cwd: turn?.cwd, project:turn?.projectDirectory, sessionId: turn?.sessionId });
    nativeReceipt(agent,turn,'source-rewrite-writer-'+index);
    if (index === 1) {
      await assert.rejects(readFile(join(directory,'final.md')), {code:'ENOENT'});
      await assert.rejects(readFile(join(directory,'old-only.txt')), {code:'ENOENT'});
    }
    await writeFile(join(directory,'final.md'),index ? '# 新结构：别复用旧稿\n新正文。' : '# OLD-FROZEN-PROSE\n旧正文从此不应出现在重写输入。');
    if (!index) await writeFile(join(directory,'old-only.txt'),'旧版独有');
    return '{}';
  }, runReviewer: async (_agent,prompt,_signal,_record,turn) => {
    nativeReceipt(_agent,turn,'source-rewrite-review');
    return reviewResult(reviewPackage(prompt),'## 审稿报告\n\n- OLD-FROZEN-REVIEW 对旧文的意见。\n- 第二条也不能用于重写。');
  }});
  assert.equal(run.command('ActivateCharter',{purpose:'Verify source rewrite',reportIntervalMs:60000}).verdict,'allow');
  assert.equal(run.command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}}).verdict,'allow');
  const accepted=run.operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.com/source-rewrite'],
    title:'选题一',angle:'角度一'});
  assert.equal(accepted.status,'accepted');
  await run.operations.writeChosenDrafts();
  const draftId=accepted.draftId;
  const scope=new TicketIndex(run.storage.db,'owner');
  const ticket=scope.forRecord('draft',draftId).key;
  assert.ok(run.operations.draftLifecycle(draftId).review);
  const server=controlServer(run.kernel,{ownerId:'owner',token:'rewrite-test',operations:run.operations});
  server.listen(0,'127.0.0.1'); await once(server,'listening'); t.after(()=>new Promise(resolve=>server.close(resolve)));
  const url='http://127.0.0.1:'+server.address().port;
  const begin = async (expectedRevision,token='rewrite-test') => {
    const response=await fetch(url+'/v1/operations/rewrite-draft',{method:'POST',
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify({draftId:ticket,note:'这次请聚焦证据，不继承原结构。',expectedRevision})});
    return {status:response.status,body:await response.json()};
  };
  assert.equal((await begin(0,'invalid-token')).status,401);
  assert.equal((await begin(7)).body.error,'draft_version_changed');
  assert.deepEqual(await begin(0),{status:200,body:{ok:true,draftId,revision:1}});
  assert.equal((await begin(1)).body.error,'draft_rewrite_busy');
  assert.equal(run.operations.draftLifecycle(draftId).review,null,'old review is not the current result');
  assert.equal(await run.operations.writeChosenDrafts(),true);
  assert.match(writes[1].prompt,/从原始材料重写/);
  assert.match(writes[1].prompt,/这次请聚焦证据/);
  assert.match(writes[1].prompt,/以本单原始材料为准/);
  assert.match(writes[1].prompt,/https:\/\/example\.com\/source-rewrite/);
  assert.doesNotMatch(writes[1].prompt,/OLD-FROZEN-|选题一|角度一|以现有 final.md 为起点/);
  assert.notEqual(writes[1].directory,writes[0].directory);
  assert.equal(writes[1].cwd,writes[1].directory,'the native writer starts inside the fresh article');
  assert.equal(writes[1].project,writes[0].cwd);
  assert.equal(writes[1].sessionId,null,'a previous native session is never resumed');
  assert.equal(await readFile(join(writes[0].directory,'old-only.txt'),'utf8'),'旧版独有');
  assert.match((await run.operations.draftText(draftId)).text,/新结构/);
  assert.equal(scope.forRecord('draft',draftId).key,ticket,'no duplicate ticket');
  assert.match(run.kernel.departmentReports('owner',0).at(-1).summary,/已从原材料重写/);
  assert.equal(run.operations.draftLifecycle(draftId).review,null);
  assert.equal(run.operations.reviseDraft({draftId}),false,'an old review cannot qualify a new revision by itself');
  let refusal;
  assert.equal(run.operations.reviseDraft({draftId:ticket},why=>{refusal=why;}),false);
  assert.match(refusal,/没有审稿报告/);
  assert.equal(run.operations.reviseDraft({draftId:ticket,note:'缩短新稿的结尾'}),true);
  await run.operations.writeChosenDrafts();
  assert.match(writes[2].prompt,/缩短新稿的结尾/);
  assert.doesNotMatch(writes[2].prompt,/OLD-FROZEN-REVIEW/);

});

test('source rewrite refuses an unknown upload and will not accept identical old prose', async t => {
  const run=await setup(t,{runWriter:async (_agent,directory) => {
    await writeFile(join(directory,'final.md'),'# 同一篇\n\n旧正文');
    return '{"title":"同一篇"}';
  }});
  run.operations.pushSignals({signals:[signal('1','2026-11-25T01:00:00Z')]});
  assert.equal(run.choose((await run.operations.topicRound('wechat')).report.reportId,'topic-1').verdict,'allow');
  await run.operations.writeChosenDrafts();
  const draftId=run.operations.drafts()[0].directiveId;
  run.storage.db.prepare("UPDATE operations_publications SET state='failed',detail='upload_outcome_unknown' WHERE draft_id=?").run(draftId);
  assert.equal(run.operations.rewriteDraft({draftId}).error,'draft_upload_unknown');
  run.storage.db.prepare("UPDATE operations_publications SET state='waiting',detail=NULL WHERE draft_id=?").run(draftId);
  assert.equal(run.operations.rewriteDraft({draftId}).ok,true);
  await run.operations.writeChosenDrafts();
  const result=run.operations.draftLifecycle(draftId);
  assert.equal(result.job.state,'blocked');
  assert.equal(result.job.reason,'revision_unchanged');
  assert.deepEqual(result.rewrite, {priorRetained:true});
  const {prior_directory}=run.storage.db.prepare('SELECT prior_directory FROM operations_draft_rewrites WHERE draft_id=?').get(draftId);
  assert.equal(await readFile(join(prior_directory,'final.md'),'utf8'),'# 同一篇\n\n旧正文');
  assert.notEqual(run.operations.overview().publications[0].state,'waiting');
});

for(const rewrite of [false,true]) test('independent scheduled writers overlap in one project, rewrite='+rewrite, async t=>{
  const gate=Promise.withResolvers(), entered=Promise.withResolvers();
  const calls=[];
  const {command,operations,config,storage}=await setup(t,{workspaceRegistry:true,writer:{kind:'dsh',bin:'/fixture/dsh'},
    runWriter:async(agent,dir,prompt,_signal,_record,turn)=>{
      const n=calls.push({dir,cwd:turn.cwd,prompt});
      nativeReceipt(agent,turn,'parallel-'+n);
      if(n===(rewrite?3:1)){ entered.resolve(); await gate.promise; }
      await writeFile(join(dir,'final.md'),'# Article '+n+'\n\nBody '+n);
      return JSON.stringify({title:'Article '+n});
    }});
  command('ActivateCharter',{purpose:'Fixture',reportIntervalMs:60000});
  command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}});
  const ids=[];
  for(const title of ['A','B']){
    const {draftId}=operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.com/'+title],title});
    ids.push(draftId);
    if(rewrite) await operations.writeChosenDrafts();
  }
  if(rewrite) for(const draftId of ids) assert.equal(operations.rewriteDraft({draftId}).ok,true);
  const step=()=>operations.writeChosenDrafts(undefined,{separateRecoveryAndReview:true});
  const first=step();
  try {
    await Promise.race([entered.promise,first.then(()=>assert.fail('first writer never started'))]);
    assert.equal(await step(),true);
    assert.equal(calls.length,rewrite?4:2);
    assert.notEqual(calls.at(-2).dir,calls.at(-1).dir);
    const root=config.workspaces.projectDirectory('wechat').path;
    for(const call of calls.slice(-2)) {
      assert.equal(call.cwd,root);
      assert.ok(call.prompt.includes(relative(root,call.dir)));
      const locks=storage.db.prepare("SELECT resources FROM execution_attempts WHERE domain='editorial'").all();
      assert.ok(locks.some(row=>JSON.parse(row.resources).some(r=>r.kind==='write_path'&&r.key===call.dir)));
    }
    assert.equal(await step(),true,'deliver B while A is still writing');
    assert.equal(operations.overview().jobs.find(job=>job.draftId===ids[1]).state,'complete');
    assert.equal(operations.activeDrafts.size,1);
  } finally { gate.resolve(); await first; }
});

test('an old review request cannot replace a source rewrite while the frozen package is being read', async t => {
  const {operations, writes} = await setup(t);
  const {draftId} = operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.test/race']});
  await operations.writeChosenDrafts();
  const review = operations.requestReview({draftId});
  assert.equal(operations.rewriteDraft({draftId, expectedRevision:0}).ok,true);
  assert.deepEqual(await review, {status:'denied',reason:'draft_version_changed'});
  assert.equal(operations.draftLifecycle(draftId).job.stage,'write');
  await operations.writeChosenDrafts();
  assert.equal(writes.length,2);
  assert.match(writes[1].prompt,/从原始材料重写/);
});

test('linked manuscripts from a sibling are not sent to a reviewer or revision writer',async t=>{
  for(const kind of ['root','manuscript','source']) await t.test(kind,async t=>{
    const {operations,writes,reviews} = await setup(t);
    const make = async name => {
      const {draftId} = operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.test/'+name]});
      await operations.writeChosenDrafts();
      return {draftId,dir:writes.at(-1).directory};
    };
    const a=await make('a'), b=await make('b');
    if(kind==='root') {
      await rm(a.dir,{recursive:true});
      await symlink(b.dir,a.dir);
    } else {
      const file=join(a.dir,kind==='source'?'sources/other.md':'final.md');
      if(kind==='manuscript') await rm(file);
      await link(join(b.dir,'final.md'),file);
    }
    const review=await operations.requestReview({draftId:a.draftId});
    assert.equal(review.status,'denied');
    assert.equal(reviews.length,0);
    assert.equal(operations.reviseDraft({draftId:a.draftId,note:'只改自己的标题'}),true);
    await operations.writeChosenDrafts();
    assert.equal(writes.length,2,'do not start a writer on a linked manuscript');
    assert.equal(operations.draftLifecycle(a.draftId).job.state,'blocked');
    assert.equal(await readFile(join(b.dir,'final.md'),'utf8'),'# 稿件 2');
  });
});

test('control rewrite → overlapping DSH writers → review → revision keep two article lineages separate',async t=>{
  const dsh={kind:'dsh',bin:'/fixture/dsh'}, calls=[], entered=Promise.withResolvers(), release=Promise.withResolvers();
  const {operations,command,config,clock,kernel}=await setup(t,{workspaceRegistry:true,writer:dsh,reviewer:dsh,sources:false,
    runWriter:async(agent,directory,prompt,_signal,_record,turn)=>{
      const key=prompt.includes('/case-alfa')?'alfa':'bravo';
      const phase=prompt.includes('从原始材料重写')?'rewrite':prompt.includes('以现有 final.md')?'edit':'old';
      const call={key,directory,phase,prompt,title:turn.title,cwd:turn.cwd,sessionId:turn.sessionId};
      calls.push(call);
      nativeReceipt(agent,turn,turn.sessionId ?? phase+'-'+key);
      if(phase==='rewrite' && calls.length===3){ entered.resolve(); await release.promise; }
      if(phase!=='edit'){
        await mkdir(join(directory,'sources'));
        await writeFile(join(directory,'sources','source.md'),phase+'-source-'+key);
        await mkdir(join(directory,'shots'));
        await writeFile(join(directory,'shots','photo.png'),phase+'-picture-'+key);
      }
      await writeFile(join(directory,'final.md'),'# '+phase+'-body-'+key+'\n![配图](shots/photo.png)\n');
      return '{}';
    },
    runReviewer:async(agent,prompt,_signal,_record,turn)=>{
      const frozen=reviewPackage(prompt);
      const key=frozen.title.endsWith('alfa')?'alfa':'bravo';
      const source=frozen.sources[0].file;
      calls.push({key,phase:'review',prompt,title:turn.title,cwd:turn.cwd,sessionId:turn.sessionId,
        source,content:await readFile(source,'utf8')});
      nativeReceipt(agent,turn,'review-'+key);
      return reviewResult(frozen,'## 审稿报告\n\n- FIX-'+key+'：新稿正文的第一句可以再短一点，结尾可以保留。');
    }});
  command('ActivateCharter',{purpose:'Two articles',reportIntervalMs:60000});
  command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}});
  const server=controlServer(kernel,{ownerId:'owner',token:'isolated',operations});
  server.listen(0,'127.0.0.1'); await once(server,'listening'); t.after(()=>new Promise(resolve=>server.close(resolve)));
  const post=async(route,body)=>{
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/v1/operations/'+route,{method:'POST',
      headers:{Authorization:'Bearer isolated','Content-Type':'application/json'},body:JSON.stringify(body)});
    const result=await res.json();
    assert.equal(res.status,200,JSON.stringify(result));
    return result;
  };
  const drafts=[];
  for(const key of ['alfa','bravo']){
    const draft=operations.startDraftFromLinks({projectId:'wechat',title:'OLD-TITLE-'+key,angle:'OLD-ANGLE-'+key,
      note:'OLD-INSTRUCTION-'+key,urls:['https://example.test/case-'+key]});
    await operations.writeChosenDrafts();
    drafts.push({...draft,key,old:calls.at(-1).directory});
  }
  for(const role of ['editor','reviewer']){
    const employeeId=operations.team.resolveRecipient({role}).employeeId;
    assert.equal(operations.team.memories.record({employeeId,projectId:'wechat',sourceRef:'other-draft',
      sourceDigest:'a'.repeat(64),validUntil:clock.value+86_400_000,text:'OLD-MEMORY-of-another-ticket'}).status,'recorded');
  }
  for(const draft of drafts) await post('rewrite-draft',{draftId:draft.ticketKey,expectedRevision:0,note:'NEW-REQUEST-'+draft.key});
  const step=()=>operations.writeChosenDrafts(undefined,{separateRecoveryAndReview:true});
  const first=step();
  try {
    await Promise.race([entered.promise,first.then(()=>assert.fail('rewrite did not start'))]);
    assert.equal(await step(),true);
    assert.equal(calls.length,4);
  } finally { release.resolve(); await first; }
  for(const _ of drafts) assert.equal(await step(),true);
  const root=config.workspaces.projectDirectory('wechat').path;
  for(const {draftId,key,old} of drafts){
    const directory=operations.draftLifecycle(draftId).draft.directory;
    assert.notEqual(directory,old);
    assert.equal((await post('review',{draftId})).status,'queued');
    await operations.writeChosenDrafts();
    assert.equal(operations.draftLifecycle(draftId).review?.state,'passed');
    assert.equal(operations.reviseDraft({draftId,note:'EDIT-'+key}),true);
    await operations.writeChosenDrafts();
    const [writer,review,edit]=calls.filter(c=>c.key===key && c.phase!=='old');
    assert.deepEqual([writer.phase,review.phase,edit.phase],['rewrite','review','edit']);
    assert.deepEqual([writer.sessionId,review.sessionId],[null,null]);
    assert.equal(review.source,join(directory,'sources','source.md'));
    assert.equal(review.content,'rewrite-source-'+key);
    assert.ok(review.prompt.includes('rewrite-body-'+key));
    assert.ok(edit.prompt.includes('FIX-'+key) && edit.prompt.includes('rewrite-body-'+key));
    assert.ok(writer.prompt.includes('NEW-REQUEST-'+key));
    assert.ok(review.prompt.includes('NEW-REQUEST-'+key));
    assert.ok(writer.prompt.includes(relative(root,directory)));
    const records=config.workspaces.artifacts({taskRef:'draft:'+draftId})
      .filter(a=>/\/(?:input\.json|prompt\.txt)$/.test(a.relativePath) && !a.relativePath.includes('/writer-0-'))
      .map(a=>config.workspaces.readArtifact(a.id).content);
    assert.equal(records.length,6,'each of rewrite, review, revision stores prompt and context');
    for(const record of records) {
      assert.doesNotMatch(record,/OLD-|old-body-|old-source-/);
      assert.ok(!record.includes(old));
      assert.ok(!record.includes(key==='alfa'?'bravo':'alfa'));
    }
    for(const c of [writer,review,edit]){
      assert.equal(c.cwd,root);
      assert.ok(records.includes(c.prompt),'the actual adapter prompt was recorded');
      assert.ok(c.prompt.includes('https://example.test/case-'+key));
      assert.doesNotMatch(c.title+' '+c.prompt,/OLD-|old-body-|old-source-/);
      assert.ok(!c.prompt.includes(old));
      assert.ok(!c.prompt.includes(key==='alfa'?'bravo':'alfa'));
    }
    assert.equal(await readFile(join(old,'final.md'),'utf8'),'# old-body-'+key+'\n![配图](shots/photo.png)\n');
    assert.equal(await readFile(join(directory,'final.md'),'utf8'),'# edit-body-'+key+'\n![配图](shots/photo.png)\n');
    assert.equal(await readFile(join(directory,'shots','photo.png'),'utf8'),'rewrite-picture-'+key);
    assert.equal(await readFile(join(old,'shots','photo.png'),'utf8'),'old-picture-'+key);
  }
  await assert.rejects(readFile(join(root,'final.md')),{code:'ENOENT'});
});

test('a pre-populated rewrite folder cannot be passed to a writer or recovered as a new delivery',async t=>{
  const {operations,writes}=await setup(t);
  const {draftId}=operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.test/original']});
  await operations.writeChosenDrafts();
  assert.equal(operations.rewriteDraft({draftId}).ok,true);
  const directory=operations.draftLifecycle(draftId).draft.directory;
  await mkdir(directory);
  await writeFile(join(directory,'final.md'),'# Other ticket');
  await writeFile(join(directory,'final.wx.html'),'<h1>Other ticket</h1>');
  await operations.writeChosenDrafts();
  assert.equal(operations.draftLifecycle(draftId).job.state,'blocked');
  assert.equal(writes.length,1);
  assert.equal((await operations.requestReview({draftId})).status,'denied');
  assert.equal(operations.retryDraft(draftId,true),false);
  assert.equal(await readFile(join(directory,'final.md'),'utf8'),'# Other ticket');
});

test('original dictation survives source rewrite, review and a local revision without requiring a URL',async t=>{
  const {operations,writes,reviews}=await setup(t,{sources:false});
  const note='这是我的原创口述，亲身试了三次以后才写下来的。';
  const {draftId}=operations.startDraftFromLinks({projectId:'wechat',note});
  await operations.writeChosenDrafts();
  assert.equal(operations.rewriteDraft({draftId,note:'先说结论'}).ok,true);
  await operations.writeChosenDrafts();
  assert.ok(writes[1].prompt.includes(note));
  assert.equal((await operations.requestReview({draftId})).status,'queued');
  await operations.writeChosenDrafts();
  assert.equal(reviews[0].topic.ownerBrief,note);
  assert.equal(reviews[0].topic.angle,'先说结论');
  assert.equal(operations.reviseDraft({draftId,note:'精简结尾'}),true);
  await operations.writeChosenDrafts();
  assert.ok(writes[2].prompt.includes(note));
  assert.ok(writes[2].prompt.includes('精简结尾'));
});

test('an interrupted writer never archives a sibling hard link as its own draft',async t=>{
  let sibling;
  const {operations,command,config}=await setup(t,{workspaceRegistry:true,sources:false,
    runWriter:async(agent,directory,_prompt,_signal,_record,turn)=>{
      nativeReceipt(agent,turn,sibling?'broken-writer':'healthy-writer');
      const file=join(directory,'final.md');
      if(!sibling){ sibling=file; await writeFile(file,'# Other ticket'); return '{}'; }
      await link(sibling,file);
      throw new Error('interrupted after linking a sibling');
    }});
  command('ActivateCharter',{purpose:'Two articles',reportIntervalMs:60000});
  command('RecordProjectDirective',{kind:'handover',payload:{department:'operations'}});
  operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.test/healthy']});
  await operations.writeChosenDrafts();
  const {draftId}=operations.startDraftFromLinks({projectId:'wechat',urls:['https://example.test/interrupted']});
  await operations.writeChosenDrafts();
  assert.equal(operations.draftLifecycle(draftId).job.state,'blocked');
  assert.equal(await operations.draftText(draftId),undefined);
  assert.equal(config.workspaces.artifacts({taskRef:'draft:'+draftId}).some(a=>a.relativePath.endsWith('/files/final.md')),false);
  assert.equal(await readFile(sibling,'utf8'),'# Other ticket');
});

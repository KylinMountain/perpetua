import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { knowLeafSignals } from '../dist/core/knowleaf.js';
import { agentText, Operations, parseTopics } from '../dist/core/operations.js';
import { callLimits, setCallLimit } from '../dist/core/resource-budget.js';
import { Storage } from '../dist/core/storage.js';

const at = (iso) => Date.parse(iso);
const signal = (externalId, occurredAt, extra = {}) => ({ source: 'x', externalId, action: 'repost',
  url: `https://x.com/a/status/${externalId}`, occurredAt: at(occurredAt), ...extra });
const topics = refs => JSON.stringify({ topics: [
  { title: '选题一', angle: '角度一', basis: [refs[0], 'invented'] },
  { title: '选题二', angle: '角度二', basis: [refs.at(-1)] },
  { title: '选题三', angle: '角度三', basis: refs },
], unread: [refs.at(-1), 'invented'] });
const promptRefs = prompt => [...new Set(prompt.match(/"ref":"(s\d+)"/g).map(match => match.slice(7, -1)))];

async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'perpetua-operations-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const clock = { value: at('2026-11-26T00:30:00Z') };
  const now = () => clock.value;
  const kernel = new Governance(storage, { now });
  let serial = 0;
  const command = (type, payload, projectId = 'wechat') => {
    const current = kernel.status('owner').find(project => project.id === projectId);
    return kernel.command('owner', { version: 1, commandId: 'ops-' + ++serial, type, projectId,
      ...(current ? { expectedVersion: current.version } : {}), payload });
  };
  assert.equal(command('CreateProject', { title: '公众号', workspace: root }).verdict, 'allow');
  assert.equal(command('ConfigureOwnerAttention', { intervalMs: 60_000, timeZone: 'Asia/Shanghai', dailyLimit: 3,
    maxDecisionsPerDigest: 5 }).verdict, 'allow');
  const prompts = [];
  const writes = [];
  const operations = new Operations(storage.db, kernel, 'owner', {
    topicAgent: { kind: 'claude', bin: '/fixture/claude' }, writer: options.writer === null ? undefined : { kind: 'claude', bin: '/fixture/claude' }, now,
    runAgent: options.runAgent ?? (async (_agent, prompt) => { prompts.push(prompt); return topics(promptRefs(prompt)); }),
    runPublish: options.runPublish,
    runWriter: options.runWriter ?? (async (_writer, directory, prompt) => {
      writes.push({ directory, prompt });
      await writeFile(join(directory, 'final.md'), '# 稿件');
      return '{"title":"成稿标题"}';
    }),
  });
  const choose = (reportId, optionId) => command('RecordProjectDirective', { kind: 'choose', sourceReportId: reportId, payload: { optionId } });
  return { root, storage, kernel, operations, clock, prompts, writes, choose, command };
}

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

test('a topic round turns the latest unplanned day into an operations decision and blocks on unusable output', async t => {
  const { operations, kernel, prompts } = await setup(t);
  assert.deepEqual(await operations.topicRound('wechat'), { status: 'empty' });
  operations.pushSignals({ signals: [signal('1', '2026-11-24T01:00:00Z'), signal('2', '2026-11-25T01:00:00Z'),
    signal('3', '2026-11-25T02:00:00Z'), signal('4', '2026-11-26T00:10:00Z')] });
  const round = await operations.topicRound('wechat');
  assert.equal(round.status, 'recorded');
  assert.equal(round.day, '2026-11-25');
  assert.equal(round.items, 2);
  assert.match(prompts[0], /2026-11-25/);
  assert.doesNotMatch(prompts[0], /status\/4"/);
  assert.deepEqual(round.topics[0].basis, ['s2']);
  const [report] = kernel.departmentReports('owner', 0);
  assert.deepEqual([report.department, report.kind, report.urgency, report.factKey], ['operations', 'decision', 'now', 'wechat-topics-2026-11-25']);
  assert.deepEqual(report.decision.options.map(option => option.label), ['选题一', '选题二', '选题三']);
  assert.equal(kernel.secretaryFeed('owner', 0).pendingCount, 1);
  assert.equal((await operations.topicRound('wechat')).day, '2026-11-24');
  assert.equal((await operations.topicRound('wechat')).status, 'empty');

  const broken = await setup(t, { runAgent: async () => 'not json' });
  broken.operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
  const failed = await broken.operations.topicRound('wechat');
  assert.equal(failed.status, 'unparsed');
  assert.deepEqual(broken.kernel.departmentReports('owner', 0).map(item => item.kind), ['blocked']);
});

test('the channel schedule runs once a day after its local time', async t => {
  const { operations, clock, prompts } = await setup(t);
  operations.pushSignals({ signals: [signal('1', '2026-11-25T01:00:00Z')] });
  assert.equal(operations.setSchedule('missing', '07:30'), false);
  assert.equal(operations.setSchedule('wechat', '08:45'), true);
  assert.equal(await operations.runDueRounds(), false);
  clock.value = at('2026-11-26T00:46:00Z');
  assert.equal(await operations.runDueRounds(), true);
  assert.equal(prompts.length, 1);
  clock.value += 60_000;
  assert.equal(await operations.runDueRounds(), false);
  assert.equal(operations.overview().schedules[0].lastRunDay, '2026-11-26');
  assert.equal(operations.setSchedule('wechat', null), true);
  assert.deepEqual(operations.overview().schedules, []);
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
  assert.equal(writes[0].directory, join(root, 'drafts', '2026-11-25-topic-2'));
  assert.match(writes[0].prompt, /wechat-news-writer/);
  assert.match(writes[0].prompt, /选题二/);
  assert.match(writes[0].prompt, /x\.com\/a\/status\/2/);
  assert.match(writes[0].prompt, /不要发布/);
  const result = kernel.departmentReports('owner', 0).at(-1);
  assert.deepEqual([result.kind, result.urgency], ['result', 'now']);
  assert.match(result.summary, /成稿标题/);
  assert.match(result.summary, /推不到草稿箱/);
  assert.equal(operations.overview().drafts[0].state, 'written');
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
  const write = async (optionId, day = '2026-11-25') => {
    operations.pushSignals({ signals: [signal(optionId + day, day + 'T01:00:00Z')] });
    const round = await operations.topicRound('wechat', day);
    assert.equal(choose(round.report.reportId, optionId).verdict, 'allow');
    assert.equal(await operations.writeChosenDrafts(), true);
    return kernel.departmentReports('owner', 0).at(-1);
  };

  const latest = () => kernel.departmentReports('owner', 0).at(-1);
  const publication = draft => operations.overview().publications.find(item => item.draftId === draft);
  const first = await write('topic-1');
  const firstDraft = operations.overview().drafts[0].directiveId;
  assert.deepEqual([first.kind, first.decision.recommendedOptionId], ['decision', 'publish']);
  assert.match(first.summary, /要推到公众号草稿箱吗/);
  assert.equal(first.decision.options[0].cost, '先在设置里选发布主机');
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

  assert.equal(operations.setPublishHost('wechat', 'aliyun'), 'host_not_found');
  storage.db.prepare("INSERT INTO hosts(owner_id,alias,label,note,added_at) VALUES ('owner','aliyun','阿里云','',1)").run();
  assert.equal(operations.setPublishHost('missing', 'aliyun'), 'project_not_found');
  assert.equal(operations.setPublishHost('wechat', 'aliyun'), 'ok');
  assert.deepEqual(operations.overview().publishHosts.map(row => ({ ...row })), [{ projectId: 'wechat', host: 'aliyun' }]);

  assert.equal(choose(noHost.reportId, 'publish').verdict, 'allow');
  assert.equal(await operations.publishApproved(), true);
  assert.equal(published.length, 0, 'a newly selected destination requires a fresh approval');
  assert.equal(choose(latest().reportId, 'publish').verdict, 'allow');
  assert.equal(await operations.publishApproved(), true);
  assert.equal(await operations.publishApproved(), false);
  assert.equal(published.length, 1);
  assert.deepEqual([published[0].host, published[0].article.title], ['aliyun', '成稿标题']);
  assert.match(published[0].directory, /drafts\/2026-11-25-topic-1$/);
  assert.match(published[0].id, /^[A-Za-z0-9-]+$/);
  assert.deepEqual([latest().kind, /已推到公众号草稿箱（经 阿里云，上传 3 张图片）/.test(latest().summary)], ['result', true]);
  assert.deepEqual([publication(firstDraft).state, publication(firstDraft).mediaId], ['published', 'media-1']);

  const second = await write('topic-2');
  assert.equal(second.decision.options[0].cost, '经 阿里云 上传');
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
  assert.equal(publication(thirdDraft).state, 'waiting', 'an interrupted publish is never retried blindly');
  assert.match(latest().summary, /第 3 次.*服务重启时发布被打断/);
  assert.equal(published.length, 3);
});

test('a draft without final.md or without a writer is reported as blocked', async t => {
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
  assert.match(unconfigured.kernel.departmentReports('owner', 0).at(-1).summary, /找不到可执行文件/);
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
  assert.deepEqual([report.kind, report.decision], ['result', undefined]);
  assert.match(report.summary, /《缺图稿件》[\s\S]*排版版暂时推不到草稿箱：.*不存在/);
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
  const round = await post('/operations/wechat-topics', { projectId: 'wechat', day: '2026-11-25' });
  assert.equal(round.status, 200);
  assert.equal((await round.json()).status, 'recorded');
  assert.equal((await post('/operations/wechat-topics', { projectId: 'wechat', day: '2026-11-20' })).status, 404);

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

test('a daily call limit stops the writer after the topic call uses the last call, and resets the next day', async t => {
  const {operations, choose, writes, kernel, storage, clock} = await setup(t);
  setCallLimit(storage.db, 'owner', 'operations', 1);
  operations.pushSignals({signals:[signal('1','2026-11-25T01:00:00Z')]});
  const round = await operations.topicRound('wechat');
  choose(round.report.reportId,'topic-1');
  await operations.writeChosenDrafts();
  assert.equal(writes.length,0);
  assert.match(operations.overview().drafts[0].detail,/上限/);
  assert.equal(kernel.portfolioBudget('owner').committedUnits,0,'agent calls do not use the governed task budget');
  assert.deepEqual(callLimits(storage.db,'owner',clock.value).find(item => item.department === 'operations'),
    {department:'operations',dailyLimit:1,usedToday:1});
  clock.value += 86_400_000;
  assert.equal(callLimits(storage.db,'owner',clock.value).find(item => item.department === 'operations').usedToday,0);
  setCallLimit(storage.db, 'owner', 'operations', null);
  assert.equal(callLimits(storage.db,'owner',clock.value).find(item => item.department === 'operations').dailyLimit,null);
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
  operations.setPublishHost('wechat','test');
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
  choose(latest().reportId,'publish');
  storage.db.exec(`CREATE TRIGGER fail_upload_report BEFORE INSERT ON department_reports
    WHEN json_extract(NEW.body,'$.kind')='result' BEGIN SELECT RAISE(ABORT,'report unavailable'); END`);
  assert.ok(await operations.publishApproved());
  assert.equal(operations.overview().publications[0].state,'published');
  storage.db.exec('DROP TRIGGER fail_upload_report');
  clock.value += 60_000;
  assert.ok(await operations.publishApproved());
  assert.equal(await operations.publishApproved(),false);
  assert.equal(uploads.length,1);
  const subject = {projectId:'wechat',accountId:'demo',articleId:'123_1',draftId:draft.directiveId};
  assert.equal(operations.followup.link({...subject,publishedAt:clock.value,cohort:'weekly'}),true);
  const end = clock.value + 6*3600000;
  const sample = {...subject,hours:6,windowEnd:end,readUsers:0,evidence:'controlled-receipt'};
  assert.equal(operations.followup.record(sample),false);
  clock.value = end;
  await operations.followup.due();
  assert.equal(operations.followup.reviews().find(x=>x.hours===6).state,'missing');
  assert.equal(operations.followup.record(sample),true);
  assert.equal(operations.followup.record({...sample,articleId:'456_1'}),false);
  assert.equal(operations.followup.record(sample),true);
  operations.pushSignals({signals:[signal('2','2026-11-24T01:00:00Z')]});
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

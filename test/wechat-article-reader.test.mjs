import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { Storage } from '../dist/core/storage.js';
import { wechatReader, wechatReaderOnHost } from '../dist/business/editorial/wechat-article-reader.js';
import { captureDatabase, rebuildHistoricalDatabase } from './helpers/historical-storage.mjs';

test('a project can authorize and read through its publishing host without a desktop token', async t => {
  const accountId = 'wx0123456789abcdef', publishedOn = '2026-04-12';
  const hostSecret = 'fixture-host-secret';
  const calls = [];
  const provider = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://fixture');
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    calls.push([url.pathname, url.searchParams.get('access_token'), body]);
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(url.pathname === '/cgi-bin/stable_token' ? { access_token: 'fixture-short-token' }
      : { is_delay: false, list: [{ ref_date: publishedOn, msgid: '101_1', title: '统计',
        detail_list: [{ stat_date: publishedOn, read_user: 23 }] }] }));
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  t.after(() => new Promise(done => provider.close(done)));
  const home = mkdtempSync(join(tmpdir(), 'wechat-stats-host-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.perpetua'));
  writeFileSync(join(home, '.perpetua', 'wechat.env'), `WECHAT_APP_ID=${accountId}\nWECHAT_APP_SECRET=${hostSecret}\n`);
  const ssh = join(home, 'fake-ssh');
  writeFileSync(ssh, `#!/bin/sh
test "$6" = aliyun || exit 99
shift 6
unset WECHAT_APP_ID WECHAT_APP_SECRET
export HOME='${home}' PERPETUA_WECHAT_API='http://127.0.0.1:${provider.address().port}/cgi-bin/'
exec "$@"
`, { mode: 0o700 });
  let hostSelected = true;
  const resolve = (project, account) => project === 'garden' && hostSelected
    ? wechatReaderOnHost(account, 'aliyun', () => hostSelected, ssh) : undefined;
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const now = Date.UTC(2026, 3, 17, 3);
  const kernel = new Governance(storage, { now: () => now });
  const command = (type, payload) => {
    const project = kernel.status('owner').find(item => item.id === 'garden');
    return kernel.command('owner', { type, payload, projectId: 'garden', version: 1, commandId: 'stats-' + type,
      ...(project ? { expectedVersion: project.version } : {}) });
  };
  assert.equal(command('CreateProject', { title: '公众号', workspace: '/fixture' }).verdict, 'allow');
  assert.equal(command('ActivateCharter', { purpose: 'Read WeChat statistics', reportIntervalMs: 60_000 }).verdict, 'allow');
  const config = { ownerId: 'owner', token: 'fixture-control', operations: { wechatStatsReader: resolve } };
  const server = controlServer(kernel, config);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(done => server.close(done)));
  const send = (path, body) => fetch(`http://127.0.0.1:${server.address().port}/v1/wechat/${path}`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const sample = { projectId: 'garden', accountId, publishedOn };
  assert.equal((await send('read', sample)).status, 403);
  assert.equal(calls.length, 0);
  const { version } = kernel.status('owner')[0];
  assert.equal((await send('setup', { projectId: 'garden', accountId, expectedVersion: version })).status, 200);
  assert.equal(config.wechat, undefined);
  assert.equal((await (await send('read', sample)).json()).status, 'recorded');
  assert.deepEqual(calls, [
    ['/cgi-bin/stable_token', null, { grant_type: 'client_credential', appid: accountId, secret: hostSecret }],
    ['/datacube/getarticletotaldetail', 'fixture-short-token', { begin_date: publishedOn, end_date: publishedOn }],
  ]);
  assert.equal(kernel.wechatReads('owner', 0)[0].snapshot.articles[0].days[0].readUsers, 23);
  assert.ok(!JSON.stringify(kernel.wechatReads('owner', 0)).includes(hostSecret));
  const mismatch = await resolve('garden', 'wxdeadbeefdeadbeef').read(publishedOn, now);
  assert.equal(mismatch.reason, 'wechat_host_account_mismatch');
  assert.equal(calls.length, 2);
  assert.equal(command('ScheduleWechatBackfill', { backfillId: 'stats-test', accountId, beginOn: publishedOn, endOn: publishedOn }).verdict, 'allow');
  hostSelected = false;
  assert.equal(await kernel.synchronizeWechat('owner', resolve, new AbortController().signal), false);
  assert.equal(calls.length, 2);
  hostSelected = true;
  assert.equal(await kernel.synchronizeWechat('owner', resolve, new AbortController().signal), true);
  assert.equal(kernel.wechatBackfills('owner', 0)[0].state, 'completed');
});

test('the authorized WeChat reader preserves cumulative windows, zero and unknown, and fences revocation', async t => {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const now = Date.UTC(2026, 3, 17, 3);
  const kernel = new Governance(storage, { now: () => now });
  let serial = 0;
  const send = (projectId, type, payload) => {
    const project = kernel.status('owner').find(item => item.id === projectId);
    return kernel.command('owner', { type, payload, projectId, version: 1, commandId: `wechat-${++serial}`,
      ...(project ? { expectedVersion: project.version } : {}) });
  };
  for (const projectId of ['garden', 'studio']) {
    assert.equal(send(projectId, 'CreateProject', { title: projectId, workspace: '/fixture' }).verdict, 'allow');
    assert.equal(send(projectId, 'ActivateCharter', { purpose: 'Read authorized content', reportIntervalMs: 10_000 }).verdict, 'allow');
  }
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let requests = 0, resultMode = 'first';
  const providerToken = 'wechat-reader-test-secret';
  const source = () => ({ is_delay: resultMode === 'first' ? 'false' : true, list: [{ ref_date: '2026-04-12', msgid: '101_1',
    title: 'A real-shaped article', content_url: 'https://mp.weixin.qq.com/s/fake', detail_list: [
      { stat_date: '2026-04-12', read_user: 0, share_user: 1 },
      { stat_date: '2026-04-13', like_user: 2, comment_count: 0 },
    ] }] });
  const reader = wechatReader('official-account', providerToken, async (url, request) => {
    assert.equal(url.origin, 'https://api.weixin.qq.com');
    assert.equal(url.pathname, '/datacube/getarticletotaldetail');
    assert.equal(url.searchParams.get('access_token'), providerToken);
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    assert.deepEqual(JSON.parse(request.body), { begin_date: '2026-04-12', end_date: '2026-04-12' });
    requests++;
    if (resultMode === 'blocked') { entered.resolve(); await resume.promise; }
    if (resultMode === 'provider-denied') return Response.json({ errcode: 40001, errmsg: providerToken });
    if (resultMode === 'mismatch') return Response.json({ list: [{ ref_date: '2026-04-11', msgid: '101_1', title: 'Wrong date', detail_list: [] }] });
    return Response.json(source());
  });
  const authToken = 'control-wechat-fixture';
  const server = controlServer(kernel, { ownerId: 'owner', token: authToken, wechat: reader });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(done => server.close(done)));
  const base = `http://127.0.0.1:${server.address().port}/v1/wechat`;
  const headers = { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' };
  const sample = { projectId: 'garden', accountId: 'official-account', publishedOn: '2026-04-12' };
  const read = (value = sample, requestHeaders = headers) => fetch(base + '/read', { method: 'POST', headers: requestHeaders, body: JSON.stringify(value) });
  assert.equal((await read(sample, { 'Content-Type': 'application/json' })).status, 401);
  assert.equal((await read()).status, 403);
  assert.equal(requests, 0);
  assert.equal(send('garden', 'GrantWechatArticleRead', { accountId: sample.accountId }).verdict, 'allow');
  assert.equal(send('studio', 'GrantWechatArticleRead', { accountId: sample.accountId }).reason, 'wechat_account_scope_conflict');
  assert.equal((await read({ ...sample, projectId: 'studio' })).status, 403);
  assert.equal((await read({ ...sample, publishedOn: '2026-04-17' })).status, 400);
  assert.equal(requests, 0);
  assert.equal((await (await read()).json()).status, 'recorded');
  assert.equal((await (await read()).json()).status, 'duplicate');
  const first = kernel.wechatReads('owner', 0)[0];
  assert.equal(first.snapshot.freshness, 'current');
  assert.deepEqual(first.snapshot.articles[0].days.map(day => day.readUsers), [0, null]);
  assert.equal(first.snapshot.articles[0].articleId, '101_1');
  assert.equal(kernel.wechatReads('other-owner', 0).length, 0);
  resultMode = 'delayed';
  assert.equal((await (await read()).json()).revision, 2);
  assert.equal(kernel.wechatReads('owner', 0)[1].snapshot.freshness, 'delayed');
  assert.deepEqual(kernel.wechatReads('owner', 0)[0], first);
  resultMode = 'provider-denied';
  assert.deepEqual(await (await read()).json(), { status: 'unavailable', reason: 'wechat_provider_error', providerCode: 40001 });
  resultMode = 'mismatch';
  assert.equal((await read()).status, 502);
  resultMode = 'blocked';
  const pending = read();
  await entered.promise;
  const rotation = await fetch(base + '/setup', { method: 'POST', headers, body: JSON.stringify({
    projectId: 'garden', expectedVersion: kernel.status('owner').find(item => item.id === 'garden').version,
    accountId: sample.accountId, accessToken: 'replacement-token',
  }) });
  assert.equal(rotation.status, 409);
  assert.equal((await rotation.json()).error, 'wechat_reader_busy');
  assert.equal(send('garden', 'RevokeWechatArticleRead', { accountId: sample.accountId }).verdict, 'allow');
  const before = requests;
  assert.equal((await read()).status, 403);
  assert.equal(requests, before);
  assert.equal(send('garden', 'GrantWechatArticleRead', { accountId: sample.accountId }).verdict, 'allow');
  resume.resolve();
  assert.equal((await pending).status, 403);
  const history = await (await fetch(`${base}/reads`, { headers })).json();
  assert.equal(history.reads.length, 2);
  assert.ok(!JSON.stringify(history).includes(providerToken));
  assert.equal(kernel.events('owner', 0).filter(event => event.type === 'wechat.articles_observed').length, 2);
  assert.equal(kernel.status('owner')[0].tasks.length, 0);
});

test('desktop WeChat setup authorizes the selected project and accepts a replacement token without rotating its grant', async t => {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const kernel = new Governance(storage);
  for (const projectId of ['garden', 'studio']) {
    kernel.command('owner', { type: 'CreateProject', projectId, commandId: 'create-' + projectId, version: 1, payload: { title: projectId, workspace: '/fixture' } });
    kernel.command('owner', { type: 'ActivateCharter', projectId, commandId: 'activate-' + projectId, version: 1, expectedVersion: 1,
      payload: { purpose: 'Desktop setup', reportIntervalMs: 60_000 } });
  }
  const config = { ownerId: 'owner', token: 'fixture-control' };
  const server = controlServer(kernel, config);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const page = await (await fetch(base)).text();
  assert.match(page, /id="settings"[\s\S]*id="wechat-setup"[\s\S]*id="wechat-secret" type="password"/);
  const script = await (await fetch(base + '/owner.js')).text();
  new Script(script);
  assert.ok(script.includes("post('/v1/wechat/setup'"));
  const setup = (projectId, accessToken, auth = config.token) => fetch(base + '/v1/wechat/setup', { method: 'POST',
    headers: { Authorization: 'Bearer ' + auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId, accessToken, accountId: 'official', expectedVersion: kernel.status('owner').find(row => row.id === projectId).version }) });
  assert.equal((await setup('garden', 'synthetic-access-token', 'wrong')).status, 401);
  assert.equal((await setup('garden', 'bad token')).status, 400);
  assert.deepEqual(await (await setup('garden', 'synthetic-access-token')).json(), { accountId: 'official', projectId: 'garden' });
  assert.equal(config.wechat.accountId, 'official');
  const version = kernel.status('owner').find(row => row.id === 'garden').version;
  assert.equal((await setup('garden', 'replacement')).status, 200);
  assert.equal(kernel.status('owner').find(row => row.id === 'garden').version, version);
  assert.equal((await setup('studio', 'replacement')).status, 409);
  assert.ok(!JSON.stringify(kernel.events('owner', 0)).includes('synthetic-access-token'));
});

test('WeChat backfill preserves the first uncompleted date through failure, restart, resume and revocation', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'perpetua-wechat-backfill-'));
  const path = join(directory, 'state.sqlite');
  let storage = await Storage.open(path);
  t.after(() => { storage.close(); rmSync(directory, { force: true, recursive: true }); });
  let now = Date.UTC(2026, 3, 17, 3);
  const clock = { now: () => now };
  let kernel = new Governance(storage, clock);
  let version;
  let serial = 0;
  const send = (type, payload, expected = 'allow') => {
    const decision = kernel.command('owner', { type, payload, projectId: 'garden', version: 1, commandId: `backfill-${++serial}`,
      ...(version ? { expectedVersion: version } : {}) });
    assert.equal(decision.verdict, expected, decision.reason);
    version = decision.entityVersion;
    return decision;
  };
  const accountId = 'backfill-account';
  const first = '2026-04-12';
  const last = '2026-04-13';
  const requested = [];
  let mode = 'delayed';
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const reader = wechatReader(accountId, 'local-backfill-secret', async (_url, request) => {
    const range = JSON.parse(request.body);
    assert.equal(range.begin_date, range.end_date);
    requested.push(range.begin_date);
    if (mode === 'blocked') return Response.json({ errcode: 40001, errmsg: 'Invalid credential' });
    if (mode === 'inflight') { entered.resolve(); await release.promise; }
    if (['no_days', 'no_readers', 'zero_readers'].includes(mode)) {
      const day = { stat_date: range.begin_date, ...(mode === 'zero_readers' ? { read_user: 0 } : {}) };
      return Response.json({ is_delay: false, list: [{ ref_date: range.begin_date, msgid: '42_1',
        title: 'Synthetic article', detail_list: mode === 'no_days' ? [] : [day] }] });
    }
    return Response.json({ is_delay: mode === 'delayed', list: [] });
  });
  const sync = () => kernel.synchronizeWechat('owner', reader, new AbortController().signal);
  const job = (id = 'initial') => kernel.wechatBackfills('owner', 0).find(item => item.backfillId === id);
  send('CreateProject', { title: 'Garden', workspace: '/fixture' });
  send('ActivateCharter', { purpose: 'Backfill official dates', reportIntervalMs: 10_000 });
  const input = { backfillId: 'initial', accountId, beginOn: first, endOn: last };
  assert.equal(send('ScheduleWechatBackfill', input, 'deny').reason, 'wechat_read_not_granted');
  send('GrantWechatArticleRead', { accountId });
  assert.equal(send('ScheduleWechatBackfill', { ...input, endOn: '2026-04-17' }, 'deny').reason, 'wechat_backfill_range_invalid');
  send('ScheduleWechatBackfill', input);
  assert.equal(await sync(), true);
  assert.equal(job().nextOn, first);
  assert.equal(job().lastReason, 'wechat_data_delayed');
  assert.equal(kernel.wechatReads('owner', 0)[0].snapshot.freshness, 'delayed');
  assert.equal(await sync(), false);

  now += 30_000;
  mode = 'current';
  storage.db.exec(`CREATE TEMP TRIGGER reject_snapshot BEFORE INSERT ON wechat_article_reads
    BEGIN SELECT RAISE(ABORT, 'snapshot fault'); END`);
  await assert.rejects(sync(), /snapshot fault/);
  assert.equal(job().nextOn, first);
  assert.equal(kernel.wechatReads('owner', 0).length, 1);
  storage.close();
  storage = await Storage.open(path);
  kernel = new Governance(storage, clock);
  kernel.recover();
  assert.equal(await sync(), true);
  assert.equal(job().nextOn, last);
  assert.equal(kernel.wechatReads('owner', 0)[1].snapshot.freshness, 'current');
  assert.equal(await sync(), false);
  now += 1_000;
  mode = 'blocked';
  assert.equal(await sync(), true);
  assert.equal(job().state, 'blocked');
  assert.equal(job().providerCode, 40001);
  assert.equal(job().nextOn, last);
  assert.equal(await sync(), false);
  send('ResumeWechatBackfill', { backfillId: 'initial' });
  mode = 'current';
  assert.equal(await sync(), true);
  assert.equal(job().state, 'completed');
  assert.equal(job().dueAt, null);
  assert.deepEqual(requested, [first, first, first, last, last]);
  assert.deepEqual(kernel.wechatBackfills('another-owner', 0), []);

  send('ScheduleWechatBackfill', { ...input, backfillId: 'stale' });
  mode = 'inflight';
  const pending = sync();
  await entered.promise;
  send('RevokeWechatArticleRead', { accountId });
  send('GrantWechatArticleRead', { accountId });
  release.resolve();
  assert.equal(await pending, true);
  assert.equal(job('stale').state, 'cancelled');
  assert.equal(job('stale').lastReason, 'wechat_grant_changed');
  assert.equal(await sync(), false);
  assert.equal(kernel.wechatReads('owner', 0).length, 3);
  send('ScheduleWechatBackfill', { ...input, backfillId: 'partial', endOn: first });
  mode = 'no_days';
  assert.equal(await sync(), true);
  assert.equal(job('partial').lastReason, 'wechat_read_users_missing');
  assert.equal(job('partial').nextOn, first);
  now = job('partial').dueAt;
  mode = 'no_readers';
  assert.equal(await sync(), true);
  assert.equal(job('partial').state, 'pending');
  assert.equal(kernel.wechatReads('owner', 0).at(-1).snapshot.articles[0].days[0].readUsers, null);
  now = job('partial').dueAt;
  mode = 'zero_readers';
  assert.equal(await sync(), true);
  assert.equal(job('partial').state, 'completed');
  assert.equal(kernel.wechatReads('owner', 0).at(-1).snapshot.articles[0].days[0].readUsers, 0);
  const previousJobs = kernel.wechatBackfills('owner', 0);
  const previousReads = kernel.wechatReads('owner', 0);
  const historicalData = captureDatabase(storage.db);
  storage.close();
  const legacy = await rebuildHistoricalDatabase(path, 39, historicalData);
  assert.equal(legacy.prepare("SELECT 1 FROM pragma_table_info('employees') WHERE name='role'").get(), undefined);
  legacy.close();
  storage = await Storage.open(path);
  kernel = new Governance(storage, clock);
  assert.deepEqual(kernel.wechatBackfills('owner', 0), previousJobs);
  assert.deepEqual(kernel.wechatReads('owner', 0), previousReads);
  assert.deepEqual(kernel.finance('owner', 0), []);
});

test('WeChat reach diagnostics use the exact cumulative window and latest source evidence', async t => {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const now = Date.UTC(2026, 3, 17, 3);
  const kernel = new Governance(storage, { now: () => now });
  let serial = 0;
  const send = (type, payload, projectId = 'garden') => {
    const project = kernel.status('owner').find(item => item.id === projectId);
    return kernel.command('owner', { type, payload, projectId, version: 1, commandId: `wechat-reach-${++serial}`,
      ...(project ? { expectedVersion: project.version } : {}) });
  };
  for (const projectId of ['garden', 'studio']) {
    assert.equal(send('CreateProject', { title: projectId, workspace: '/fixture' }, projectId).verdict, 'allow');
    assert.equal(send('ActivateCharter', { purpose: 'Compare authorized WeChat data', reportIntervalMs: 60_000 }, projectId).verdict, 'allow');
  }
  const accountId = 'analytics-account';
  assert.equal(send('GrantWechatArticleRead', { accountId }).verdict, 'allow');
  const baseline = [{ publishedOn: '2026-04-10', articleId: '101_1' }, { publishedOn: '2026-04-11', articleId: '102_1' }];
  const target = { publishedOn: '2026-04-12', articleId: '103_1' };
  let stage = 'delayed';
  const reader = wechatReader(accountId, 'reach-token-fixture', async (_url, req) => {
    const date = JSON.parse(req.body).begin_date;
    const article = [...baseline, target].find(item => item.publishedOn === date);
    const second = new Date(Date.parse(date) + 86_400_000).toISOString().slice(0, 10);
    const detail_list = [{ stat_date: date, read_user: 1 }];
    if (article !== target || stage !== 'missing') detail_list.push({ stat_date: second,
      read_user: article === target ? 0 : article === baseline[0] ? 10 : 11 });
    return Response.json({ is_delay: article === target && stage === 'delayed', list: [{ ref_date: date, msgid: article.articleId,
      title: 'Fixture reading', detail_list }] });
  });
  const read = article => kernel.readWechatArticles('owner', { projectId: 'garden', accountId, publishedOn: article.publishedOn }, reader);
  for (const article of [...baseline, target]) assert.equal((await read(article)).status, 'recorded');
  const input = { accountId, target, baseline, windowDays: 2, cohortEvidenceDigest: 'a'.repeat(64), expectedRevision: 0 };
  assert.equal(send('DiagnoseWechatArticleReach', input, 'studio').reason, 'wechat_read_not_granted');
  assert.equal(send('DiagnoseWechatArticleReach', { ...input, baseline: [baseline[0], baseline[0]] }).reason, 'wechat_reach_baseline_invalid');
  assert.equal(send('DiagnoseWechatArticleReach', input).verdict, 'allow');
  const original = kernel.wechatReachReports('owner', 0)[0];
  assert.equal(original.report.target.quality, 'delayed');
  assert.equal(original.report.state, 'insufficient_evidence');
  assert.equal(original.report.medianReadUsers, '10.5');
  assert.equal(original.report.target.readUsers, null);
  stage = 'current';
  assert.equal((await read(target)).revision, 2);
  assert.equal(send('DiagnoseWechatArticleReach', { ...input, expectedRevision: 1 }).verdict, 'allow');
  const second = kernel.wechatReachReports('owner', 0)[1];
  assert.equal(second.report.state, 'below_baseline');
  assert.equal(second.report.target.readUsers, 0);
  assert.equal(second.report.target.sourceRevision, 2);
  assert.equal(second.report.differenceReadUsers, '-10.5');
  assert.ok(second.report.gaps.includes('comparable_click_through_unavailable'));
  assert.equal(send('DiagnoseWechatArticleReach', { ...input, baseline: [...baseline].reverse(), expectedRevision: 2 }).reason,
    'wechat_reach_unchanged');
  stage = 'missing';
  assert.equal((await read(target)).revision, 3);
  assert.equal(send('DiagnoseWechatArticleReach', { ...input, expectedRevision: 2 }).verdict, 'allow');
  const reports = kernel.wechatReachReports('owner', 0);
  assert.deepEqual(reports[0], original);
  assert.deepEqual(reports[1], second);
  assert.equal(reports[2].report.target.quality, 'statistic_day_missing');
  assert.equal(reports[2].report.target.readUsers, null);
  assert.equal(reports[2].report.state, 'insufficient_evidence');
  assert.deepEqual(kernel.wechatReachReports('another-owner', 0), []);
  assert.equal(kernel.status('owner')[0].tasks.length, 0);
  assert.equal(kernel.status('owner')[0].experiments.length, 0);
});

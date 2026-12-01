import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { Storage } from '../dist/core/storage.js';
import { wechatReader } from '../dist/core/wechat-article-reader.js';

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

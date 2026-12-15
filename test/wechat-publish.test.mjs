import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chmod } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { createPublicationRunner, localImages, PublicationOutcomeUnknown, publishResult, publishScript, stagePublication } from '../dist/business/editorial/wechat-publish.js';

const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000'
  + '1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');

async function draft(t, html) {
  const directory = await mkdtemp(join(tmpdir(), 'perpetua-publish-draft-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'shots'));
  await writeFile(join(directory, 'shots', 'a b.png'), png);
  await writeFile(join(directory, 'shots', 'c.png'), png);
  await writeFile(join(directory, 'final.wx.html'), html);
  return directory;
}

test('a text-only draft gets a reproducible approved cover without changing the body',async t=>{
  const html='<p>这篇是纯文字。</p>',root=await draft(t,html);
  const a=await stagePublication(root,{title:'一篇纯文字稿'}),b=await stagePublication(root,{title:'一篇纯文字稿'});
  t.after(()=>Promise.all([rm(a,{recursive:true,force:true}),rm(b,{recursive:true,force:true})]));
  const article=JSON.parse(await readFile(join(a,'article.json'),'utf8'));
  assert.equal(article.cover,'images/generated-cover.png');
  const cover=await readFile(join(a,article.cover));
  assert.equal(cover.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  assert.ok(cover.length<=1024*1024);
  assert.deepEqual(cover,await readFile(join(b,article.cover)));
  assert.equal(await readFile(join(a,'final.wx.html'),'utf8'),html);
});

test('only local images are staged, renamed and rewritten in the html', async t => {
  const html = '<p><img src="shots/a%20b.png"><img alt="x" src=\'shots/c.png\'><img src="https://mmbiz.qpic.cn/x.png"><img src="shots/c.png"></p>';
  assert.deepEqual(localImages(html), ['shots/a%20b.png', 'shots/c.png']);
  const staging = await stagePublication(await draft(t, html), { title: '标题' });
  t.after(() => rm(staging, { recursive: true, force: true }));
  assert.deepEqual((await readdir(join(staging, 'images'))).sort(), ['1-a_b.png', '2-c.png']);
  const staged = await readFile(join(staging, 'final.wx.html'), 'utf8');
  assert.equal(staged, '<p><img src="images/1-a_b.png"><img alt="x" src=\'images/2-c.png\'><img src="https://mmbiz.qpic.cn/x.png"><img src="images/2-c.png"></p>');
  assert.deepEqual(JSON.parse(await readFile(join(staging, 'article.json'), 'utf8')), { title: '标题' });
  assert.equal(await readFile(join(staging, 'wechat_publish.py'), 'utf8'), await readFile(publishScript, 'utf8'));
});

test('inline base64 images become files so the draft box gets real image URLs', async t => {
  const inline = 'data:image/png;base64,' + png.toString('base64');
  const staging = await stagePublication(await draft(t, `<img src="${inline}"><img src="shots/c.png"><img src="${inline}">`), { title: 'x' });
  t.after(() => rm(staging, { recursive: true, force: true }));
  assert.deepEqual((await readdir(join(staging, 'images'))).sort(), ['1-inline.png', '2-c.png']);
  assert.deepEqual(await readFile(join(staging, 'images', '1-inline.png')), png);
  assert.equal(await readFile(join(staging, 'final.wx.html'), 'utf8'),
    '<img src="images/1-inline.png"><img src="images/2-c.png"><img src="images/1-inline.png">');
});

test('images outside the draft or missing are refused before anything is sent', async t => {
  await assert.rejects(stagePublication(await draft(t, '<img src="../../etc/passwd">'), { title: 'x' }), /稿件目录外/);
  await assert.rejects(stagePublication(await draft(t, '<img src="shots/none.png">'), { title: 'x' }), /不存在/);
});

test('the publish script result is read from its last line', () => {
  assert.deepEqual(publishResult('noise\n{"mediaId":"m1","images":2}\n'), { mediaId: 'm1', images: 2 });
  assert.throws(() => publishResult('{"error":"公众号接口 token 返回 40164：invalid ip"}'), /40164/);
  assert.throws(() => publishResult('Traceback ...'), /没有给出结果/);
});

test('the publish script uploads images and the cover, then adds one draft with unescaped Chinese', async t => {
  const calls = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const path = request.url.split('?')[0];
    calls.push({ path, query: request.url.split('?')[1] ?? '', body });
    const reply = {
      '/stable_token': { access_token: 'token-1', expires_in: 7200 },
      '/media/uploadimg': { url: 'https://mmbiz.qpic.cn/uploaded-' + calls.length + '.png' },
      '/material/add_material': { media_id: 'thumb-1', url: 'https://mmbiz.qpic.cn/thumb.png' },
      '/draft/add': { media_id: 'draft-1' },
    }[path] ?? { errcode: 40001, errmsg: 'unknown' };
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(reply));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const staging = await stagePublication(await draft(t, '<p>中文正文<img src="shots/a%20b.png"><img src="shots/c.png"></p>'),
    { title: '中文标题', expectedAccountId: 'app-1' });
  t.after(() => rm(staging, { recursive: true, force: true }));
  const home = await mkdtemp(join(tmpdir(), 'perpetua-publish-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const run = env => new Promise(resolve => execFile('python3', [join(staging, 'wechat_publish.py'), staging],
    { env: { PATH: process.env.PATH, HOME: home, PERPETUA_WECHAT_API: `http://127.0.0.1:${server.address().port}/`, ...env } },
    (error, stdout) => resolve({ code: error?.code ?? 0, stdout })));

  const missing = await run({});
  assert.equal(missing.code, 1);
  assert.match(JSON.parse(missing.stdout).error, /wechat\.env/);
  assert.equal(calls.length, 0);

  await mkdir(join(home, '.perpetua'));
  await writeFile(join(home, '.perpetua', 'wechat.env'), 'WECHAT_APP_ID=app-1\nWECHAT_APP_SECRET="secret-1"\n');
  const done = await run({});
  assert.deepEqual(JSON.parse(done.stdout), { mediaId: 'draft-1', accountId: 'app-1', images: 2 });
  assert.deepEqual(calls.map(call => call.path), ['/stable_token', '/media/uploadimg', '/media/uploadimg', '/material/add_material', '/draft/add']);
  assert.deepEqual(JSON.parse(calls[0].body), { grant_type: 'client_credential', appid: 'app-1', secret: 'secret-1' });
  assert.match(calls[1].query, /access_token=token-1/);
  assert.match(calls[3].query, /type=image/);
  const raw = calls[4].body.toString('utf8');
  assert.match(raw, /中文标题/, 'Chinese is sent as UTF-8, not \\u escapes');
  const article = JSON.parse(raw).articles[0];
  assert.equal(article.thumb_media_id, 'thumb-1');
  assert.equal(article.content, '<p>中文正文<img src="https://mmbiz.qpic.cn/uploaded-2.png"><img src="https://mmbiz.qpic.cn/uploaded-3.png"></p>');
});

test('a rewritten article updates the draft it came from instead of adding a second one', async t => {
  const calls = [];
  let updateError = null;
  const original = { title: '原题', content: '<p>原文</p>' };
  let lookup = { news_item: [original] };
  let lostResponse = null;
  let invalidMedia = null;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const path = request.url.split('?')[0];
    const body = Buffer.concat(chunks);
    calls.push({ path, body });
    const update = path === '/draft/update' ? JSON.parse(body) : null;
    if (path === lostResponse) { request.socket.destroy(); return; }
    const invalidUpdate = update && (Array.isArray(update.articles) || typeof update.articles?.title !== 'string');
    const reply = path === invalidMedia ? { errcode: 40007 } :
      invalidUpdate ? { errcode: 40032, errmsg: 'invalid articles' } : updateError && update ? updateError : {
      '/stable_token': { access_token: 'token-1', expires_in: 7200 },
      '/media/uploadimg': { url: 'https://mmbiz.qpic.cn/uploaded-' + calls.length + '.png' },
      '/material/add_material': { media_id: 'thumb-1', url: 'https://mmbiz.qpic.cn/thumb.png' },
      '/draft/get': lookup,
      '/draft/update': { errcode: 0, errmsg: 'ok' },
      '/draft/add': { media_id: 'draft-2' },
    }[path] ?? { errcode: 40001, errmsg: 'unknown' };
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(reply));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const staging = await stagePublication(await draft(t, '<p>改过的正文<img src="shots/c.png"></p>'), { title: '改过的标题', updateMediaId: 'draft-1', expectedAccountId: 'app-1' });
  t.after(() => rm(staging, { recursive: true, force: true }));
  assert.deepEqual(JSON.parse(await readFile(join(staging, 'article.json'), 'utf8')), { title: '改过的标题' },
    'the media id stays out of the approved content digest');
  assert.deepEqual(JSON.parse(await readFile(join(staging, 'update.json'), 'utf8')), { mediaId: 'draft-1', accountId: 'app-1' });
  const home = await mkdtemp(join(tmpdir(), 'perpetua-publish-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, '.perpetua'));
  await writeFile(join(home, '.perpetua', 'wechat.env'), 'WECHAT_APP_ID=app-1\nWECHAT_APP_SECRET=secret-1\n');
  const run = () => new Promise(resolve => execFile('python3', [join(staging, 'wechat_publish.py'), staging],
    { env: { PATH: process.env.PATH, HOME: home, PERPETUA_WECHAT_API: `http://127.0.0.1:${server.address().port}/` } },
    (error, stdout) => resolve({ code: error?.code ?? 0, stdout })));

  const updated = await run();
  assert.deepEqual(JSON.parse(updated.stdout), { mediaId: 'draft-1', accountId: 'app-1', images: 1, updated: true });
  assert.deepEqual(calls.map(call => call.path), ['/stable_token', '/draft/get', '/media/uploadimg', '/material/add_material', '/draft/update']);
  const body = JSON.parse(calls.at(-1).body);
  assert.deepEqual([body.media_id, body.index], ['draft-1', 0]);
  assert.equal(body.articles.title, '改过的标题');

  lookup = { media_id: 'draft-1', news_item: [{ ...original, article_type: 'news' }] };
  updateError = { errcode: 40033, errmsg: 'invalid charset' };
  calls.length = 0;
  const rejected = await run();
  assert.equal(rejected.code, 1);
  assert.match(JSON.parse(rejected.stdout).error, /40033/);
  assert.equal(calls.at(-1).path, '/draft/update');

  // An invalid update target must not create another draft under the same approval.
  updateError = { errcode: 40007, errmsg: 'invalid media_id' };
  calls.length = 0;
  const missing = await run();
  assert.equal(missing.code, 1);
  assert.equal(JSON.parse(missing.stdout).outcome, 'not_written');
  assert.deepEqual(calls.map(call => call.path), ['/stable_token', '/draft/get', '/media/uploadimg', '/material/add_material', '/draft/update']);

  calls.length = 0;
  lostResponse = '/draft/update';
  const lost = await run();
  assert.equal(lost.code, 1);
  assert.equal(JSON.parse(lost.stdout).outcome, 'unknown');
  assert.equal(calls.at(-1).path, '/draft/update');
  assert.ok(!calls.some(call => call.path === '/draft/add'));

  lostResponse = '/draft/get';
  calls.length = 0;
  assert.equal(JSON.parse((await run()).stdout).outcome, 'not_written');
  assert.deepEqual(calls.map(c => c.path), ['/stable_token', '/draft/get']);
  lostResponse = null;
  updateError = null;
  for (const path of ['/media/uploadimg', '/material/add_material']) {
    invalidMedia = path;
    calls.length = 0;
    assert.equal(JSON.parse((await run()).stdout).outcome, 'not_written');
    assert.equal(calls.at(-1).path, path, '40007 on a media upload cannot authorize a new draft');
    assert.ok(!calls.some(call => ['/draft/add', '/draft/update'].includes(call.path)));
  }
  invalidMedia = null;

  lookup={errcode:40007,errmsg:'invalid media_id'};
  calls.length=0;
  const replacement=await run();
  assert.equal(JSON.parse(replacement.stdout).mediaId,'draft-2');
  assert.deepEqual(JSON.parse(calls[1].body),{media_id:'draft-1'});
  assert.deepEqual(calls.map(c=>c.path),['/stable_token','/draft/get','/media/uploadimg','/material/add_material','/draft/add']);
  for (const uncertain of [
    { news_item: [{ ...original, title: '人工置顶的另一篇' }, original] },
    { news_item: [original, {}] }, { news_item: [null] }, { news_item: [{}] },
    { news_item: [{ ...original, article_type: 'newspic' }] },
    { news_item: [{ ...original, article_type: null }] },
    { news_item: [{ ...original, title: ' ' }] }, { news_item: [{ ...original, content: 42 }] },
    { media_id: 'other', news_item: [original] }, { appid: 'app-2', news_item: [original] },
    { errcode: 40001 }, { errcode: '40007' }, { errcode: 40007, news_item: [original] },
    { errcode: 40007, media_id: 'other' }, { errcode: false, news_item: [original] },
    [], {}, { news_item: [] },
  ]) {
    lookup = uncertain;
    calls.length = 0;
    const refused = await run();
    assert.equal(refused.code, 1, JSON.stringify(uncertain));
    assert.equal(JSON.parse(refused.stdout).outcome, 'not_written');
    assert.deepEqual(calls.map(c => c.path), ['/stable_token', '/draft/get'], 'refuse before uploading any images');
  }
  lookup = { errcode: 40007 };
  for (const target of [null, {}, { mediaId: 'draft-1' }, { mediaId: 'draft-1', accountId: '' },
    { media_id: 'draft-1', accountId: 'app-1' },
    ...[null, '', ' ', ' draft-1', 42].map(mediaId => ({ mediaId, accountId: 'app-1' }))]) {
    await writeFile(join(staging, 'update.json'), JSON.stringify(target));
    calls.length = 0;
    const refused = await run();
    assert.equal(refused.code, 1, JSON.stringify(target));
    assert.equal(JSON.parse(refused.stdout).outcome, 'not_written');
    assert.deepEqual(calls, [], 'invalid targets must not become first uploads or authorize a 40007 replacement');
  }
  await writeFile(join(staging, 'update.json'), JSON.stringify({ mediaId: 'draft-1', accountId: 'app-1' }));
  await writeFile(join(home, '.perpetua', 'wechat.env'), 'WECHAT_APP_ID=app-2\nWECHAT_APP_SECRET=fixture\n');
  calls.length = 0;
  const wrongAccount = await run();
  assert.equal(wrongAccount.code, 1);
  assert.equal(JSON.parse(wrongAccount.stdout).outcome, 'not_written');
  assert.match(JSON.parse(wrongAccount.stdout).error, /公众号与已有草稿不一致/);
  assert.deepEqual(calls, [], 'never make a request when the expected account changes');
});

test('src attributes with spaces around = are rewritten too', async t => {
  const inline = 'data:image/png;base64,' + png.toString('base64');
  const staging = await stagePublication(await draft(t, `<img src = "${inline}"><IMG SRC= 'shots/c.png'>`), { title: 'x' });
  t.after(() => rm(staging, { recursive: true, force: true }));
  assert.equal(await readFile(join(staging, 'final.wx.html'), 'utf8'), `<img src = "images/1-inline.png"><IMG SRC= 'images/2-c.png'>`);
});

test('publish failures say whether the host was unreachable or the remote step failed, and never crash', async t => {
  const directory = await draft(t, '<img src="shots/big.png">');
  // Larger than a pipe buffer, so an ssh that exits without reading makes tar hit EPIPE.
  await writeFile(join(directory, 'shots', 'big.png'), Buffer.concat([png, randomBytes(400_000)]));
  const bin = await mkdtemp(join(tmpdir(), 'perpetua-fake-ssh-'));
  t.after(() => rm(bin, { recursive: true, force: true }));
  const fake = async (name, body) => {
    const path = join(bin, name);
    await writeFile(path, '#!/bin/sh\n' + body + '\n');
    await chmod(path, 0o755);
    return path;
  };
  const refuse = createPublicationRunner({ ssh: await fake('refuse', 'echo "ssh: connect to host x port 22: Connection refused" >&2; exit 255') });
  await assert.rejects(refuse('aliyun', directory, { title: 'x' }, 'd1'), /连不上发布主机 aliyun：ssh: connect to host x port 22: Connection refused/);
  // Simulate a remote commit followed by SSH disconnect before the receipt reaches the daemon.
  const remoteWrite = join(bin, 'remote-effect');
  const lost = createPublicationRunner({ ssh: await fake('lost',
    'cat >/dev/null; printf "write\n" >> ' + JSON.stringify(remoteWrite) + '; exit 255') });
  await assert.rejects(lost('aliyun', directory, { title: 'x' }, 'd1'), PublicationOutcomeUnknown);
  assert.equal(await readFile(remoteWrite, 'utf8'), 'write\n');
  const nopython = createPublicationRunner({ ssh: await fake('nopython', 'cat >/dev/null; echo "sh: python3: command not found" >&2; exit 127') });
  await assert.rejects(nopython('aliyun', directory, { title: 'x' }, 'd1'), /发布主机 aliyun 上执行失败（退出码 127）：sh: python3: command not found/);
  const hang = createPublicationRunner({ ssh: await fake('hang', 'exec sleep 30'), timeoutMs: 300 });
  await assert.rejects(hang('aliyun', directory, { title: 'x' }, 'd1'), /发布超过 .* 分钟没有结束/);
  const ok = createPublicationRunner({ ssh: await fake('ok', 'n=$(wc -c); [ "$n" -gt 400000 ] && echo \'{"mediaId":"m1","images":1}\'') });
  assert.deepEqual(await ok('aliyun', directory, { title: 'x' }, 'd1'), { mediaId: 'm1', images: 1 });
  await assert.rejects(ok('-oProxyCommand=x', directory, { title: 'x' }, 'd1'), /别名不合法/);
});

test('the publish script refuses an article over the content limit before uploading anything', async t => {
  const staging = await stagePublication(await draft(t, '<p>' + '字'.repeat(19_950) + '</p><img src="shots/c.png">'), { title: '长文' });
  t.after(() => rm(staging, { recursive: true, force: true }));
  const result = await new Promise(resolve => execFile('python3', [join(staging, 'wechat_publish.py'), staging],
    { env: { PATH: process.env.PATH, HOME: staging, PERPETUA_WECHAT_API: 'http://127.0.0.1:9/' } },
    (error, stdout) => resolve({ code: error?.code ?? 0, stdout })));
  assert.equal(result.code, 1);
  assert.match(JSON.parse(result.stdout).error, /超过公众号草稿 20000 字符的上限/);
});

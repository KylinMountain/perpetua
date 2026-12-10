import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, open, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { writerPrompt } from '../dist/business/editorial/operations.js';

const script = fileURLToPath(new URL('../dist/inspect-wechat-layout.js', import.meta.url));

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'wechat-layout-check-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  return { cwd, layout: join(cwd, 'final.wx.html') };
}

function run(cwd, ...args) {
  const child = spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', timeout: 3000 });
  assert.ifError(child.error);
  assert.equal(child.stderr, '');
  assert.ok(child.stdout.length < 256, 'only bounded output goes into the transcript');
  return { code: child.status, output: child.stdout, result: JSON.parse(child.stdout) };
}

test('layout checker returns only structure and inline image counts without echoing HTML', async t => {
  const { cwd, layout } = await fixture(t);
  const encoded = Buffer.alloc(20_000, 65).toString('base64');
  const html = '<h2>Distinct private title</h2><h3>Subheading</h3>' +
    '<!-- <h3>not visible</h3> --><style>x::before { content:"<table>"; }</style>' +
    '<img title="quoted > allowed" src="data:image/jpeg;base64,' + encoded + '"><table class=x><tr></tr></table>' +
    '<img src="shots/sentinel-name.png">';
  await writeFile(layout, html);
  const { code, output, result } = run(cwd);
  assert.equal(code, 0);
  assert.deepEqual(result, { status: 'ok', bytes: Buffer.byteLength(html),
    tags: { h1: 0, h2: 1, h3: 1, h4: 0, h5: 0, h6: 0, img: 2, table: 1 }, inlineImageRefs: 1 });
  assert.doesNotMatch(output, /Distinct private title|data:image|base64|sentinel-name|<h2|QUFBQUFB/);
  assert.equal(await readFile(layout, 'utf8'), html, 'the checker must not rewrite the layout');
  assert.match(writerPrompt({ title: 'fixture', angle: 'fixture', urls: [] }), /inspect-wechat-layout\.js/);
});

test('layout checker never dumps incomplete inline image data or exception/argument text', async t => {
  const { cwd, layout } = await fixture(t);
  const missing = run(cwd);
  assert.deepEqual(missing.result, { status: 'layout_unavailable' });
  assert.equal(missing.code, 1);
  await writeFile(layout, '<h2>fixture</h2><img src="data:image/jpeg;base64,SECRETPARTIAL');
  const truncated = run(cwd);
  assert.equal(truncated.result.inlineImageRefs, 1);
  assert.doesNotMatch(truncated.output, /SECRETPARTIAL|data:image|<img/);
  assert.deepEqual(run(cwd, '/not/a/diagnostic/input/private.jpg').result, { status: 'unexpected_arguments' });
  const file = await open(layout, 'w');
  await file.truncate(12 * 1024 * 1024 + 1);
  await file.close();
  assert.deepEqual(run(cwd).result, { status: 'layout_too_large' });
  await rm(layout);
  await mkdir(layout);
  assert.deepEqual(run(cwd).result, { status: 'not_a_regular_file' });
});

test('layout checker will not read a symbolic link instead of the article layout', { skip: process.platform === 'win32' }, async t => {
  const { cwd, layout } = await fixture(t);
  const target = join(cwd, 'private-target');
  await writeFile(target, '<h3>secret text</h3>');
  await symlink(target, layout);
  assert.deepEqual(run(cwd).result, { status: 'not_a_regular_file' });
});

test('writing and revision prompts open with different tasks and retain delivery guards', () => {
  const topic = { title: 'fixture', angle: '主题角度', urls: ['https://example.invalid/source'] };
  const writing = writerPrompt(topic, 'tech-essay-writer');
  assert.match(writing, /^请用 tech-essay-writer skill 写一篇公众号文章/);
  const revision = writerPrompt(topic, 'tech-essay-writer', { ownerNote: '修正标题', report: '核对事实' });
  assert.match(revision, /^老板要你修改本篇。以现有 final\.md 为起点/);
  assert.doesNotMatch(revision, /写一篇公众号文章/);
  assert.match(revision, /老板的话：修正标题[\s\S]*审稿报告：\n核对事实/);
  for (const prompt of [writing, revision]) {
    assert.match(prompt, /sources\/.*来源/);
    assert.match(prompt, /inspect-wechat-layout\.js/);
    assert.match(prompt, /不要输出其中任何片段/);
    assert.match(prompt, /\{"title":"文章标题"\}/);
  }
});

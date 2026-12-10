import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { departmentReportSchema } from '../dist/core/domain.js';
import { Governance } from '../dist/core/governance.js';
import { Storage } from '../dist/core/storage.js';
import { ReviewMaterialError, freezeContent, verifyFrozenContent } from '../dist/business/editorial/content-review.js';
import { runAgentSession } from '../dist/core/agent-session-runner.js';

const report = overrides => ({
  reportId: 'report-1', department: 'engineering', projectId: 'project-1', factKey: 'fact-1',
  causationId: 'cause-1', createdAt: 1, kind: 'result', urgency: 'digest', summary: '做完了', evidenceRefs: [],
  ...overrides,
});

test('an over-long department summary is clipped to the card line instead of rejecting the report', () => {
  const parsed = departmentReportSchema.parse(report({ summary: '长'.repeat(4_000) }));
  assert.equal(parsed.summary.length, 1_000);
  assert.ok(parsed.summary.endsWith('…'));
  const short = departmentReportSchema.parse(report({ summary: '一句正常的汇报' }));
  assert.equal(short.summary, '一句正常的汇报');
});

test('a 4000-character report still comes back through the real department path (PP-00010 shape)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perpetua-long-report-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storage = await Storage.open(join(root, 'state.sqlite'));
  t.after(() => storage.close());
  const governance = new Governance(storage);
  assert.equal(governance.command('owner', { version: 1, commandId: 'create-long-report-project', type: 'CreateProject',
    projectId: 'long-report', payload: { title: '长汇报', workspace: root } }).verdict, 'allow');
  const recorded = governance.reportFromDepartment('owner', report({
    reportId: 'long-report-1', projectId: 'long-report', summary: '这次交付的说明'.repeat(500),
  }));
  assert.equal(recorded.status, 'recorded');
  const [saved] = governance.departmentReports('owner', 0);
  assert.equal(saved.summary.length, 1_000);
  assert.ok(saved.summary.endsWith('…'));
});

test('more evidence refs than the card shows keep the first 16 and still record the report', () => {
  const parsed = departmentReportSchema.parse(report({ evidenceRefs: Array.from({ length: 20 }, (_, i) => 'ref-' + i) }));
  assert.equal(parsed.evidenceRefs.length, 16);
  assert.equal(parsed.evidenceRefs[0], 'ref-0');
});

async function draft(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'perpetua-hard-limits-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'sources'));
  for (const [name, text] of Object.entries(files)) await writeFile(join(root, name), text);
  return root;
}

test('review freezing references a 14KB draft with 850KB of sources instead of copying them', async t => {
  const body = 'x'.repeat(14_000);
  const root = await draft(t, {
    'final.md': body,
    'sources/page-1.html': 'a'.repeat(300_000),
    'sources/page-2.html': 'b'.repeat(200_000),
    'sources/page-3.html': 'c'.repeat(200_000),
    'sources/page-4.html': 'd'.repeat(150_000),
  });
  const frozen = await freezeContent(root, '标题', { title: '标题', angle: '角度', urls: [] });
  assert.equal(frozen.version, 2);
  assert.equal(frozen.markdown.text, undefined, 'the draft body is not copied into the package');
  assert.equal(frozen.markdown.size, body.length);
  assert.equal(frozen.markdown.digest, createHash('sha256').update(body).digest('hex'));
  assert.equal(frozen.markdown.absolutePath, join(frozen.access.root, 'final.md'));
  assert.equal(frozen.sources.length, 4);
  assert.match(frozen.packageDigest, /^[a-f0-9]{64}$/);
  const big = frozen.sources.find(source => source.path === 'sources/page-1.html');
  assert.equal(big.text, undefined, 'source text is not copied into the package');
  assert.equal(big.size, 300_000);
  assert.equal(big.absolutePath, join(frozen.access.root, 'sources/page-1.html'));
  assert.equal(big.digest, createHash('sha256').update('a'.repeat(300_000)).digest('hex'),
    'the streamed digest still covers the whole file');
  assert.equal(frozen.access.mode, 'read_only');
  assert.equal(frozen.access.root, frozen.markdown.absolutePath.slice(0, -'/final.md'.length));
  assert.ok(Buffer.byteLength(JSON.stringify(frozen)) < 20_000, 'a reference package stays small');
});

test('the whole package no longer has a total size limit: over 1MB of sources still freezes and verifies', async t => {
  const root = await draft(t, {
    'final.md': '正文',
    ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => ['sources/page-' + i + '.html', 'x'.repeat(200_000)])),
  });
  const frozen = await freezeContent(root, '标题', { title: '标题', angle: '角度', urls: [] });
  assert.equal(frozen.sources.length, 6);
  assert.equal(frozen.sources.reduce((sum, source) => sum + source.size, 0), 1_200_000);
  assert.ok(Buffer.byteLength(JSON.stringify(frozen)) < 20_000, '1.2MB of sources becomes a small reference list');
  assert.deepEqual(await verifyFrozenContent(frozen), []);
});

test('a draft larger than the old 2MB limit is referenced, not rejected', async t => {
  const body = 'x'.repeat(2 * 1024 * 1024 + 1);
  const root = await draft(t, { 'final.md': body });
  const frozen = await freezeContent(root, '标题', { title: '标题', angle: '角度', urls: [] });
  assert.equal(frozen.markdown.size, body.length);
  assert.equal(frozen.markdown.digest, createHash('sha256').update(body).digest('hex'));
  assert.equal(frozen.markdown.text, undefined);
});

test('a changed or missing referenced file is reported instead of being read as the frozen version', async t => {
  const root = await draft(t, { 'final.md': '正文', 'sources/page.html': '原始来源' });
  const frozen = await freezeContent(root, '标题', { title: '标题', angle: '角度', urls: [] });
  await writeFile(join(root, 'sources/page.html'), '审稿期间被替换的来源');
  const changed = await verifyFrozenContent(frozen);
  assert.equal(changed.length, 1);
  assert.equal(changed[0].path, 'sources/page.html');
  assert.equal(changed[0].kind, 'changed');

  const missingRoot = await draft(t, { 'final.md': '正文', 'sources/page.html': '会被删掉的来源' });
  const missing = await freezeContent(missingRoot, '标题', { title: '标题', angle: '角度', urls: [] });
  await rm(join(missingRoot, 'sources/page.html'));
  const problems = await verifyFrozenContent(missing);
  assert.deepEqual(problems.map(problem => [problem.path, problem.kind]), [['sources/page.html', 'missing']]);
});

test('an empty draft is still refused with a reason the Owner can act on', async t => {
  const root = await draft(t, { 'final.md': '   \n' });
  await assert.rejects(() => freezeContent(root, '标题', { title: '标题', angle: '角度', urls: [] }), error => {
    assert.ok(error instanceof ReviewMaterialError);
    assert.equal(error.code, 'empty_draft');
    assert.match(error.message, /final\.md/);
    return true;
  });
});

test('too many sources keep one snapshot per name and the smallest 32; the rest are named, not refused', async t => {
  const files = Object.fromEntries(Array.from({ length: 33 }, (_, i) => ['sources/' + String(i).padStart(2, '0') + '.md', 'x'.repeat(i + 1)]));
  const root = await draft(t, { 'final.md': '正文', ...files,
    'sources/40-bill.md': 'b'.repeat(300 * 1024), 'sources/00.html': '<p>same source as 00.md</p>' });
  const frozen = await freezeContent(root, '标题', { title: '标题', angle: '角度', urls: [] });
  assert.equal(frozen.sources.length, 32);
  assert.ok(!frozen.sources.some(source => source.path === 'sources/00.html'), 'one snapshot per source name');
  assert.equal(frozen.sources[0].path, 'sources/00.md');
  assert.deepEqual(frozen.omittedSources.map(source => source.path), ['sources/32.md', 'sources/40-bill.md']);
  const plain = await draft(t, { 'final.md': '正文', 'sources/a.md': 'a' });
  assert.equal(Object.hasOwn(await freezeContent(plain, '标题', { title: '标题', angle: '角度', urls: [] }), 'omittedSources'), false,
    'a package within budget keeps its previous shape and digest');
  const crowded = await draft(t, { 'final.md': '正文',
    ...Object.fromEntries(Array.from({ length: 321 }, (_, i) => ['sources/' + i + '.md', 'x'])) });
  await assert.rejects(() => freezeContent(crowded, '标题', { title: '标题', angle: '角度', urls: [] }), /太多/);
});

test('an agent turn that exceeds the output buffer says the result is incomplete and what to do next', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perpetua-output-limit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'project');
  await mkdir(cwd);
  const bin = join(root, 'noisy-cli.mjs');
  await writeFile(bin, '#!/usr/bin/env node\n' +
    "for await (const _ of process.stdin) { /* drain */ }\n" +
    "process.stdout.write('{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"' + 'x'.repeat(4096) + '\"}}\\n');\n",
    { mode: 0o700 });
  await assert.rejects(() => runAgentSession({ agent: { kind: 'codex', bin }, mode: 'engineering', cwd, prompt: '做点事',
    maxOutputBytes: 1024, timeoutMs: 10_000 }), error => {
    assert.match(error.message, /输出超过 1KB 上限/);
    assert.match(error.message, /本轮结果没有完整取回/);
    assert.match(error.message, /会话记录/);
    return true;
  });
});

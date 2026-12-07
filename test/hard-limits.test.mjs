import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { departmentReportSchema } from '../dist/core/domain.js';
import { Governance } from '../dist/core/governance.js';
import { Storage } from '../dist/core/storage.js';
import { ReviewMaterialError, freezeContent } from '../dist/core/content-review.js';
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

test('review freezing starts on a 14KB draft with 850KB of sources, keeping oversized sources as excerpts', async t => {
  const body = 'x'.repeat(14_000);
  const root = await draft(t, {
    'final.md': body,
    'sources/page-1.html': 'a'.repeat(300_000),
    'sources/page-2.html': 'b'.repeat(200_000),
    'sources/page-3.html': 'c'.repeat(200_000),
    'sources/page-4.html': 'd'.repeat(150_000),
  });
  const frozen = await freezeContent(root, '标题', { title: '标题', angle: '角度', urls: [] });
  assert.equal(frozen.markdown.text, body);
  assert.equal(frozen.sources.length, 4);
  assert.match(frozen.packageDigest, /^[a-f0-9]{64}$/);
  const big = frozen.sources.find(source => source.path === 'sources/page-1.html');
  assert.equal(big.truncated, true);
  assert.match(big.text, /\[来源没有全部放入本次材料：原文 293KB/);
  assert.match(big.text, /sources\/page-1\.html/);
  assert.equal(big.digest, createHash('sha256').update('a'.repeat(300_000)).digest('hex'),
    'the streamed digest still covers the whole file');
  assert.deepEqual(Object.keys(frozen.markdown).sort(), ['digest', 'text'], 'read-time sizes stay out of the package');
  assert.equal(frozen.sources.find(source => source.path === 'sources/page-4.html').truncated, undefined);
});

test('the whole package no longer fails at 768KB', async t => {
  const root = await draft(t, {
    'final.md': '正文',
    ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => ['sources/page-' + i + '.html', 'x'.repeat(200_000)])),
  });
  const frozen = await freezeContent(root, '标题', { title: '标题', angle: '角度', urls: [] });
  assert.equal(frozen.sources.length, 8);
  const inline = frozen.sources.reduce((sum, source) => sum + Buffer.byteLength(source.text), 0);
  assert.ok(inline <= 2 * 1024 * 1024 + 8 * 200, 'the prompt stays inside the inline budget');
});

test('an oversized draft file gives the file name and the next step instead of a bare refusal', async t => {
  const root = await draft(t, { 'final.md': 'x'.repeat(2 * 1024 * 1024 + 1) });
  await assert.rejects(() => freezeContent(root, '标题', { title: '标题', angle: '角度', urls: [] }), error => {
    assert.ok(error instanceof ReviewMaterialError);
    assert.equal(error.code, 'final_too_large');
    assert.match(error.message, /final\.md/);
    assert.match(error.message, /2MB/);
    assert.match(error.message, /再发起审稿/);
    return true;
  });
});

test('too many sources names the limit and how to get under it', async t => {
  const files = Object.fromEntries(Array.from({ length: 33 }, (_, i) => ['sources/' + i + '.md', 'x']));
  const root = await draft(t, { 'final.md': '正文', ...files });
  await assert.rejects(() => freezeContent(root, '标题', { title: '标题', angle: '角度', urls: [] }), /最多 32 份/);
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

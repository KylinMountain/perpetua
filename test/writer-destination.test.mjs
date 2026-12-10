import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { verifiedWriterDirectory } from './fixtures/writer-destination.mjs';

test('writer replay independently checks the invocation destination and never falls back to shared root', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'writer-destination-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const article = join(root, '稿件 A'), other = join(root, '另一篇');
  await Promise.all([mkdir(article), mkdir(other)]);
  const allowed = [article];
  assert.equal(await verifiedWriterDirectory('全新的任务说明\n本篇交付目录：'+article+'\n不依赖后续措辞。',root,root,allowed), article);
  assert.equal(await verifiedWriterDirectory('没有目录字段。',article,root,allowed), article);
  for (const prompt of ['没有目录字段。','本篇交付目录：'+other,'本篇交付目录：'+root]) {
    await assert.rejects(verifiedWriterDirectory(prompt,root,root,allowed),/missing or wrong registered draft destination/);
  }
  assert.deepEqual(await readdir(root), ['另一篇','稿件 A'].sort());
  assert.deepEqual(await readdir(article), []);
  assert.deepEqual(await readdir(other), []);
});

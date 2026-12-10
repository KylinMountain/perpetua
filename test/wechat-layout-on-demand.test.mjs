import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { currentWechatLayout, prepareWechatLayout } from '../dist/business/editorial/wechat-layout.js';

test('on-demand output is bound to the Markdown even when a sync preserves mtimes', async t => {
  const folder = await mkdtemp(join(tmpdir(),'wechat-layout-'));
  t.after(() => rm(folder,{recursive:true,force:true}));
  const md = join(folder,'final.md'), html = join(folder,'final.wx.html');
  const original = '# 旧稿\n\n## 正文一\n\n内容。';
  await writeFile(md,original);
  await prepareWechatLayout(folder,()=>true);
  const first = await currentWechatLayout(folder,original);
  assert.match(first,/正文一/);
  const altered = original.replace('正文一','正文二');
  await writeFile(md,altered);
  await utimes(md,new Date(100),new Date(100));
  assert.equal(await currentWechatLayout(folder,altered),null);
  await prepareWechatLayout(folder,()=>true);
  assert.match(await readFile(html,'utf8'),/正文二/);
  assert.equal(await readFile(md,'utf8'),altered);
});

test('on-demand layout never follows a replacement path or writes a revoked attempt', async t => {
  const folder = await mkdtemp(join(tmpdir(),'wechat-layout-'));
  t.after(() => rm(folder,{recursive:true,force:true}));
  const md=join(folder,'final.md'), html=join(folder,'final.wx.html'), other=join(folder,'saved');
  await writeFile(md,'# 稿件\n\n正文。');
  await writeFile(other,'unchanged');
  await symlink(other,html);
  let checks=0;
  await assert.rejects(prepareWechatLayout(folder,()=>++checks===1), /稿件已变化/);
  assert.equal(await readFile(other,'utf8'),'unchanged');
  await prepareWechatLayout(await realpath(folder),()=>true);
  assert.equal(await readFile(other,'utf8'),'unchanged');
  assert.match(await readFile(html,'utf8'),/正文。/);
});

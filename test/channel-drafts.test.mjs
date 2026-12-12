import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { channelDraftPackage, markdownTitle } from '../dist/business/editorial/channel-drafts.js';

async function article(t, files = {}) {
  const root = await mkdtemp(join(tmpdir(), 'channel-draft-article-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, data] of Object.entries(files)) {
    await mkdir(join(root, name, '..'), { recursive: true });
    await writeFile(join(root, name), data);
  }
  return root;
}

test('the channel title comes from front matter or the first heading outside code, as plain text', () => {
  assert.equal(markdownTitle('```bash\n# 安装依赖\nnpm i\n```\n\n# 真正的**标题** `v2`\n'), '真正的标题 v2');
  assert.equal(markdownTitle('---\ntitle: "前置标题"\n---\n# 正文标题\n'), '前置标题');
  assert.equal(markdownTitle('\n\n# [链接标题](https://example.com) 与 snake_case_name ##\n'), '链接标题 与 snake_case_name');
  assert.equal(markdownTitle('~~~\n# 只有代码\n~~~\n正文'), '');
});

test('pictures in code stay as written, awkward local names are packaged, and missing ones are named', async t => {
  const root = await article(t, { 'shots/a.png': 'a', 'shots/b (1).png': 'b', 'shots/logo.svg': 'svg', 'cover.bmp': 'bmp' });
  const text = [
    '# 标题',
    '![一](./shots/a.png "说明")',
    '![二](<shots/b (1).png>)',
    '![二again](shots/b%20(1).png)',
    '<img src="shots/logo.svg" alt="x">',
    '![远程](http://example.com/x.png) ![内联](data:image/png;base64,AA==)',
    '![位图](cover.bmp)',
    '```html\n<img src="missing.svg">\n![示例](does-not-exist.png)\n```',
    '行内 `![x](nowhere.png)` 也不上传',
  ].join('\n\n');
  const draft = channelDraftPackage(root, text, '标题', 'juejin');
  assert.deepEqual([...draft.images.keys()].sort(), ['cover.bmp', 'perpetua-images/2.png', 'shots/a.png', 'shots/logo.svg']);
  assert.match(draft.text, /!\[一\]\(shots\/a\.png\)/);
  assert.equal(draft.text.match(/perpetua-images\/2\.png/g).length, 2, 'two spellings of one file share one copy');
  assert.match(draft.text, /<img src="missing\.svg">/);
  assert.match(draft.text, /http:\/\/example\.com\/x\.png/);
  assert.deepEqual(draft.ignoredRefs.sort(), ['does-not-exist.png', 'missing.svg', 'nowhere.png']);

  assert.throws(() => channelDraftPackage(root, '# 标题\n\n![缺](shots/gone.png)', '标题', 'zhihu'),
    error => error.message.includes('shots/gone.png') && !error.message.includes(root));
  assert.throws(() => channelDraftPackage(root, '# 标题\n\n![外](../a.png)', '标题', 'zhihu'), /不在稿件目录内/);
});

test('a code example that reaches a real picture outside the package is refused', async t => {
  const outside = await article(t, { 'secret.png': 'private' });
  const root = await article(t, {});
  assert.throws(() => channelDraftPackage(root, '# 标题\n\n```md\n![x](' + join(outside, 'secret.png') + ')\n```', '标题', 'juejin'),
    /同步会把它上传/);
  const draft = channelDraftPackage(root, '# 标题\n\n```md\n![x](/no/such/picture.png)\n```', '标题', 'juejin');
  assert.deepEqual(draft.ignoredRefs, ['/no/such/picture.png']);
});

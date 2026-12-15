import { draftRoot } from './draft-files.js';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const renderer = fileURLToPath(new URL('../../../integrations/wechat-layout/md2wx.py', import.meta.url));
const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const marker = /^<!-- perpetua-layout:v1:([a-f0-9]{64}) -->\n/;
const htmlLimit = 12 * 1024 * 1024;
const textLimit = 1024 * 1024;

async function localFile(root: string, name: string, maximum: number) {
  const path = join(root, name), info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > maximum || await realpath(path) !== path) throw new Error('稿件文件不可用。');
  return { path, info };
}

// Existing hand-laid HTML still works. Files produced here are bound to the exact Markdown bytes,
// not just a timestamp (in particular after restore/sync operations that preserve times).
export async function currentWechatLayout(directory: string, markdown: string) {
  try {
    const root = draftRoot(directory);
    const [source, layout] = await Promise.all([
      localFile(root, 'final.md', textLimit), localFile(root, 'final.wx.html', htmlLimit),
    ]);
    const html = await readFile(layout.path, 'utf8');
    const stamped = marker.exec(html);
    if (stamped) return stamped[1] === digest(markdown) ? html : null;
    return layout.info.mtimeMs >= source.info.mtimeMs ? html : null;
  } catch { return null; }
}

// Only explicit preview or preparation calls this. Rendering never loads images, runs a model,
// or changes the source; the preview and uploader already handle relative image references.
export async function prepareWechatLayout(directory: string, stillCurrent: () => boolean) {
  const root = draftRoot(directory);
  const source = await localFile(root, 'final.md', textLimit);
  const text = await readFile(source.path, 'utf8');
  if (!text.trim() || !stillCurrent()) throw new Error('当前稿件不能排版。');
  if (await currentWechatLayout(root, text)) return;
  const temp = await mkdtemp(join(tmpdir(), 'perpetua-layout-'));
  const staging = join(root, '.wechat-layout-' + randomUUID());
  try {
    const input = join(temp, 'final.md'), output = join(temp, 'layout.html');
    await writeFile(input, text, { mode: 0o600 });
    try {
      await run('python3', [renderer, input, '-o', output], { timeout: 20_000, maxBuffer: 64 * 1024 });
    } catch {
      throw new Error('公众号排版脚本未能运行，请检查本机 Python 3。');
    }
    const html = await readFile((await localFile(await realpath(temp), 'layout.html', htmlLimit)).path, 'utf8');
    if (!html.includes('<span leaf=')) throw new Error('排版脚本没有生成有效正文。');
    await writeFile(staging, '<!-- perpetua-layout:v1:' + digest(text) + ' -->\n' + html, { flag: 'wx', mode: 0o600 });
    if (!stillCurrent() || await readFile((await localFile(root, 'final.md', textLimit)).path, 'utf8') !== text || !stillCurrent())
      throw new Error('稿件已变化，请重新预览。');
    // Never follow final.wx.html if it was replaced with a link. Do not replace a layout that another request just produced.
    if (!await currentWechatLayout(root, text) && stillCurrent()) await rename(staging, join(root, 'final.wx.html'));
  } finally {
    await Promise.all([rm(temp, { recursive: true, force: true }), rm(staging, { force: true })]);
  }
}

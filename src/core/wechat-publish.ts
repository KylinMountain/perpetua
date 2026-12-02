import { execFile, spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { platform, tmpdir } from 'node:os';
import { dirname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Puts a written draft into the WeChat draft box by way of a publish host: the draft
// directory is staged locally, piped over ssh as a tar stream, and the host runs
// integrations/wechat-publish/wechat_publish.py with its own credentials.

export type PublishRun = (host: string, directory: string, article: { title: string }, id: string, signal?: AbortSignal)
  => Promise<{ mediaId: string; images: number }>;

const imageLimit = 1024 * 1024;
export const publishScript = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'integrations', 'wechat-publish', 'wechat_publish.py');

const imageSources = (html: string) => [...new Set([...html.matchAll(/<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi)].map(match => match[1]))];

// Images the draft box cannot fetch by itself: files next to the draft and inline data: URIs.
export function localImages(html: string): string[] {
  return imageSources(html).filter(source => !/^https?:/i.test(source) && !/^data:(?!image\/)/i.test(source));
}

const run = (command: string, args: string[]) => new Promise<void>((resolve, reject) =>
  execFile(command, args, { timeout: 60_000 }, error => error ? reject(error) : resolve()));

// Copies final.wx.html and the images it uses into a fresh directory as files under images/.
// Inline data: images are decoded. WeChat body images must be PNG or JPEG under 1MB, so on
// macOS anything else or anything larger is re-encoded to JPEG with sips.
export async function stagePublication(directory: string, article: { title: string }) {
  const staging = await mkdtemp(join(tmpdir(), 'perpetua-publish-'));
  try {
    let html = await readFile(join(directory, 'final.wx.html'), 'utf8');
    await mkdir(join(staging, 'images'), { recursive: true });
    for (const [index, source] of localImages(html).entries()) {
      let from: string, base: string;
      const inline = /^data:image\/([a-z+]+);base64,(.*)$/is.exec(source);
      if (inline) {
        base = `${index + 1}-inline.${inline[1].toLowerCase() === 'jpeg' ? 'jpg' : inline[1].toLowerCase().replace('+xml', '')}`;
        from = join(staging, 'images', 'source-' + base);
        await writeFile(from, Buffer.from(inline[2], 'base64'));
      } else if (/^data:/i.test(source)) {
        throw new Error('稿件里有无法识别的内嵌图片。');
      } else {
        const relative = normalize(decodeURI(source));
        if (relative.startsWith('..') || relative.startsWith(sep)) throw new Error('稿件引用了稿件目录外的图片：' + source);
        from = join(directory, relative);
        await stat(from).catch(() => { throw new Error('稿件引用的图片不存在：' + source); });
        base = `${index + 1}-${relative.split(sep).pop()!.replace(/[^A-Za-z0-9._-]/g, '_')}`;
      }
      let name = 'images/' + base;
      const usable = /\.(png|jpe?g)$/i.test(base) && (await stat(from)).size <= imageLimit;
      if (!usable && platform() === 'darwin') {
        name = name.replace(/\.[^./]+$/, '') + '.jpg';
        await run('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '75', '-Z', '1600', from, '--out', join(staging, name)]);
        if ((await stat(join(staging, name))).size > imageLimit) {
          await run('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '55', '-Z', '1200', from, '--out', join(staging, name)]);
        }
      } else if (!inline) await copyFile(from, join(staging, name));
      else await rename(from, join(staging, name));
      if (inline && from !== join(staging, name)) await rm(from, { force: true });
      for (const quote of ['"', "'"]) html = html.split(`=${quote}${source}${quote}`).join(`=${quote}${name}${quote}`);
    }
    await writeFile(join(staging, 'final.wx.html'), html);
    await writeFile(join(staging, 'article.json'), JSON.stringify({ title: article.title }));
    await copyFile(publishScript, join(staging, 'wechat_publish.py'));
    return staging;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

export function publishResult(stdout: string): { mediaId: string; images: number } {
  const line = stdout.trim().split('\n').at(-1) ?? '';
  let parsed: { mediaId?: unknown; images?: unknown; error?: unknown };
  try { parsed = JSON.parse(line); } catch { throw new Error('发布脚本没有给出结果：' + line.slice(0, 300)); }
  if (typeof parsed.error === 'string') throw new Error(parsed.error);
  if (typeof parsed.mediaId !== 'string') throw new Error('发布脚本没有返回草稿 ID。');
  return { mediaId: parsed.mediaId, images: typeof parsed.images === 'number' ? parsed.images : 0 };
}

export const runPublication: PublishRun = async (host, directory, article, id, signal) => {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(host)) throw new Error('发布主机别名不合法。');
  if (!/^[A-Za-z0-9-]{1,80}$/.test(id)) throw new Error('稿件 ID 不合法。');
  const staging = await stagePublication(directory, article);
  try {
    const remote = `d="$HOME/.perpetua/publish/${id}"; rm -rf "$d" && mkdir -p "$d" && tar -C "$d" -xf - && python3 "$d/wechat_publish.py" "$d"`;
    const tar = spawn('tar', ['-C', staging, '-cf', '-', '.'], { signal });
    const ssh = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '--', host, remote], { signal });
    tar.stdout.pipe(ssh.stdin);
    let stdout = '', stderr = '';
    ssh.stdout.on('data', chunk => { stdout += chunk; });
    ssh.stderr.on('data', chunk => { stderr += chunk; });
    tar.on('error', () => ssh.kill());
    const code = await new Promise<number | null>((resolve, reject) => {
      ssh.on('error', reject);
      ssh.on('close', resolve);
    });
    if (code !== 0 && !stdout.trim()) throw new Error(`连不上发布主机 ${host}：` + (stderr.trim().split('\n').at(-1) ?? '').slice(0, 300));
    return publishResult(stdout);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
};

import { textOnlyWechatCover } from './wechat-cover.js';
import { createHash } from 'node:crypto';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { platform, tmpdir } from 'node:os';
import { dirname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Puts a written draft into the WeChat draft box by way of a publish host: the draft
// directory is staged locally, piped over ssh as a tar stream, and the host runs
// integrations/wechat-publish/wechat_publish.py with its own credentials.

// `updateMediaId` names the draft this version replaces: the 草稿箱 entry is updated in place instead of a second
// draft appearing beside it. The media id is staged in its own file, so it never enters the approved content digest.
export type PublishArticle = { title: string; digest?: string; stillAuthorized?: () => boolean; updateMediaId?: string; expectedAccountId?: string };
export type PublishRun = (host: string, directory: string, article: PublishArticle, id: string, signal?: AbortSignal)
  => Promise<{ mediaId: string; images: number; updated?: boolean; accountId?: string }>;

export class PublicationOutcomeUnknown extends Error {}
class PublicationRejected extends Error {}

const imageLimit = 1024 * 1024;
export const publishScript = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'integrations', 'wechat-publish', 'wechat_publish.py');

const imageSource = /(<img\b[^>]*?\bsrc\s*=\s*["'])([^"']+)(["'])/gi;
const imageSources = (html: string) => [...new Set([...html.matchAll(imageSource)].map(match => match[2]))];

// Images the draft box cannot fetch by itself: files next to the draft and inline data: URIs.
export function localImages(html: string): string[] {
  return imageSources(html).filter(source => !/^https?:/i.test(source) && !/^data:(?!image\/)/i.test(source));
}

const run = (command: string, args: string[]) => new Promise<void>((resolve, reject) =>
  execFile(command, args, { timeout: 60_000 }, error => error ? reject(error) : resolve()));

// Copies final.wx.html and the images it uses into a fresh directory as files under images/.
// Inline data: images are decoded. WeChat body images must be PNG or JPEG under 1MB, so on
// macOS anything else or anything larger is re-encoded to JPEG with sips.
export async function stagePublication(directory: string, article: Pick<PublishArticle, 'title' | 'updateMediaId' | 'expectedAccountId'>) {
  const staging = await mkdtemp(join(tmpdir(), 'perpetua-publish-'));
  try {
    const root = await realpath(directory);
    const inside = async (path: string) => {
      const resolved = await realpath(path);
      if (!resolved.startsWith(root + sep)) throw new Error('稿件文件在目录外');
      return resolved;
    };
    let html = await readFile(await inside(join(directory, 'final.wx.html')), 'utf8');
    await mkdir(join(staging, 'images'), { recursive: true });
    const staged = new Map<string, string>();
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
        from = await inside(join(directory, relative)).catch(() => { throw new Error('稿件引用的图片不存在或位于目录外：' + source); });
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
      staged.set(source, name);
    }
    html = html.replace(imageSource, (_match, open: string, source: string, close: string) => open + (staged.get(source) ?? source) + close);
    await writeFile(join(staging, 'final.wx.html'), html);
    const cover=staged.size ? undefined : 'images/generated-cover.png';
    if (cover) await writeFile(join(staging,cover),textOnlyWechatCover(article.title));
    await writeFile(join(staging, 'article.json'), JSON.stringify({ title: article.title,...(cover?{cover}:{}) }));
    if (article.updateMediaId || article.expectedAccountId) await writeFile(join(staging, 'update.json'),
      JSON.stringify({ mediaId: article.updateMediaId, accountId: article.expectedAccountId }));
    await copyFile(publishScript, join(staging, 'wechat_publish.py'));
    return staging;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

async function stagedDigest(staging: string) {
  const files = ['article.json', 'final.wx.html', ...(await readdir(join(staging, 'images'))).sort().map(name => 'images/' + name)];
  const manifest = await Promise.all(files.map(async name =>
    [name, createHash('sha256').update(await readFile(join(staging, name))).digest('hex')]));
  return createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
}

export async function draftDigest(directory: string, title: string) {
  const staging = await stagePublication(directory, { title });
  try { return await stagedDigest(staging); }
  finally { await rm(staging, { recursive: true, force: true }); }
}

export function publishResult(stdout: string): Awaited<ReturnType<PublishRun>> {
  const line = stdout.trim().split('\n').at(-1) ?? '';
  let parsed: { mediaId?: unknown; images?: unknown; updated?: unknown; accountId?: unknown; error?: unknown; outcome?: unknown };
  try { parsed = JSON.parse(line); } catch { throw new Error('发布脚本没有给出结果：' + line.slice(0, 300)); }
  if (typeof parsed.error === 'string') {
    if (parsed.outcome === 'unknown') throw new PublicationOutcomeUnknown(parsed.error);
    if (parsed.outcome === 'not_written') throw new PublicationRejected(parsed.error);
    throw new Error(parsed.error);
  }
  if (typeof parsed.mediaId !== 'string' || !parsed.mediaId.trim()) throw new Error('发布脚本没有返回草稿 ID。');
  return { mediaId: parsed.mediaId, images: typeof parsed.images === 'number' ? parsed.images : 0,
    ...(typeof parsed.updated === 'boolean' ? { updated: parsed.updated } : {}),
    ...(typeof parsed.accountId === 'string' ? { accountId: parsed.accountId } : {}) };
}

const exitCode = (child: ChildProcess) => new Promise<number | null>((resolve, reject) => {
  child.on('error', reject);
  child.on('close', resolve);
});

// ssh exits with 255 for its own failures (unreachable, refused, auth); any other code is the remote command's.
export function createPublicationRunner(options: { ssh?: string; timeoutMs?: number } = {}): PublishRun {
  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  return async (host, directory, article, id, signal) => {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(host)) throw new Error('发布主机别名不合法。');
    if (!/^[A-Za-z0-9-]{1,80}$/.test(id)) throw new Error('稿件 ID 不合法。');
    const staging = await stagePublication(directory, article);
    const timeout = AbortSignal.timeout(timeoutMs);
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      if (article.digest && await stagedDigest(staging) !== article.digest) throw new Error('稿件内容已变化，需要重新确认');
      if (article.stillAuthorized && !article.stillAuthorized()) throw new Error('项目状态或目标主机已变化');
      const remote = `d="$HOME/.perpetua/publish/${id}"; rm -rf "$d" && mkdir -p "$d" && tar -C "$d" -xf - && python3 "$d/wechat_publish.py" "$d"`;
      const tar = spawn('tar', ['-C', staging, '-cf', '-', '.'], { signal: stop, stdio: ['ignore', 'pipe', 'ignore'] });
      const ssh = spawn(options.ssh ?? 'ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15',
        '-o', 'ServerAliveCountMax=4', '--', host, remote], { signal: stop });
      // ssh may exit before reading everything (host refused, remote mkdir failed); its exit code says why.
      ssh.stdin.on('error', () => {});
      tar.stdout.on('error', () => {});
      tar.stdout.pipe(ssh.stdin);
      // Once ssh is gone nothing drains tar, which would otherwise block on a full pipe forever.
      ssh.on('close', () => tar.kill());
      let stdout = '', stderr = '';
      ssh.stdout.on('data', chunk => { stdout += chunk; });
      ssh.stderr.on('data', chunk => { stderr += chunk; });
      const [packed, code] = await Promise.allSettled([exitCode(tar), exitCode(ssh)]);
      // The remote can complete even if its SSH reply is lost. A captured structured receipt still counts;
      // after dispatch, only the script's explicit pre-write/rejection receipt is safe to retry.
      if (stdout.trim()) try { return publishResult(stdout); }
      catch (error) {
        if (error instanceof PublicationRejected || error instanceof PublicationOutcomeUnknown) throw error;
        throw new PublicationOutcomeUnknown('发布主机没有给出可核验的上传回执。');
      }
      if (code.status === 'rejected' && ssh.pid === undefined) throw code.reason;
      if (timeout.aborted && !signal?.aborted)
        throw new PublicationOutcomeUnknown(`发布超过 ${Math.round(timeoutMs / 60_000)} 分钟没有结束，已中止。草稿箱里可能已经有这篇，请先去后台确认。`);
      if (code.status === 'rejected') throw new PublicationOutcomeUnknown('与发布主机的连接中断，未收到上传回执。');
      const reason = (stderr.trim().split('\n').at(-1) ?? '').slice(0, 300);
      if (code.value === 255) throw new PublicationOutcomeUnknown(`连不上发布主机 ${host}：` + (reason || 'ssh 连接失败'));
      if (packed.status === 'rejected' || packed.value !== 0) throw new PublicationOutcomeUnknown('本机打包或主机接收稿件未完成，未收到上传回执。');
      throw new PublicationOutcomeUnknown(`发布主机 ${host} 上执行失败（退出码 ${code.value}）：` + (reason || '没有输出'));
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  };
}

export const runPublication = createPublicationRunner();

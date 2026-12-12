import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { z } from 'zod';

export const draftChannel = z.enum(['juejin', 'zhihu', 'xiaohongshu']);
export type DraftChannel = z.infer<typeof draftChannel>;

export function channelDraftBin() {
  const bin = process.env.PERPETUA_WECHATSYNC_BIN;
  return bin && isAbsolute(bin) ? bin : undefined;
}

// Wechatsync CLI 1.2.0 scans the whole Markdown with these two patterns, code included, skips
// references starting with http://, https:// or data:, resolves the rest against the article file
// and uploads those whose extension it knows. Everything below is built around that behaviour.
const cliImagePatterns = () => [/!\[[^\]]*\]\(([^)]+)\)/g, /<img[^>]+src=["']([^"']+)["'][^>]*>/gi];
const cliRemote = (ref: string) => ref.startsWith('http://') || ref.startsWith('https://') || ref.startsWith('data:');
const imageTypes = new Set(['.png','.jpg','.jpeg','.gif','.webp','.svg','.bmp']);
const packagedImages = 'perpetua-images/';

type Range = [number, number];
/** Fenced code blocks and inline code spans, as character ranges. */
function codeRanges(text: string) {
  const ranges: Range[] = [];
  let open: { mark: string; start: number } | undefined, offset = 0;
  for (const line of text.split('\n')) {
    const end = offset + line.length + 1, fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!open && fence && !(fence[1]![0] === '`' && fence[2]!.includes('`'))) open = { mark:fence[1]!, start:offset };
    else if (open && fence && fence[1]![0] === open.mark[0] && fence[1]!.length >= open.mark.length && !fence[2]!.trim()) {
      ranges.push([open.start, end]); open = undefined;
    }
    offset = end;
  }
  if (open) ranges.push([open.start, text.length]);
  const fenced = [...ranges];
  for (const match of text.matchAll(/(?<!`)(`+)(?!`)((?:[^\n]|\n(?![ \t]*\n))*?[^`])\1(?!`)/g)) {
    if (!inside(fenced, match.index!)) ranges.push([match.index!, match.index! + match[0].length]);
  }
  return ranges;
}
const inside = (ranges: Range[], index: number) => ranges.some(([start, end]) => index >= start && index < end);

/** The article's title: front matter `title:`, otherwise its first `#` heading outside code, as plain text. */
export function markdownTitle(text: string) {
  text = text.replace(/^\uFEFF/, '').trimStart();
  const front = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  const declared = front && /^title:\s*["']?(.+?)["']?\s*$/m.exec(front[1]!)?.[1];
  if (declared) return plainTitle(declared);
  const body = front ? text.slice(front[0].length) : text, code = codeRanges(body);
  for (const match of body.matchAll(/^ {0,3}#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/gm))
    if (!inside(code, match.index!)) return plainTitle(match[1]!);
  return '';
}

function plainTitle(value: string) {
  return value.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/<[^>]+>/g, '')
    .replace(/(`+)(.+?)\1/g, '$2').replace(/(\*\*|__|~~)(?=\S)(.+?)(?<=\S)\1/g, '$2')
    .replace(/(^|[^\p{L}\p{N}*_])([*_])(?=\S)(.+?)(?<=\S)\2(?![\p{L}\p{N}])/gu, '$1$3')
    .replace(/\\([\\`*_{}[\]()#+\-.!~<>])/g, '$1').replace(/\s+/g, ' ').trim();
}

export function channelDraftPackage(directory: string, text: string, title: string, platform: DraftChannel) {
  const root = realpathSync(directory);
  title = [...title.trim()].slice(0, { juejin: 80, zhihu: 100, xiaohongshu: 20 }[platform]).join('');
  if (!title) throw new Error('稿件缺少标题。');
  if (platform === 'xiaohongshu' && text.length > 10_000) throw new Error('小红书长文超过 10,000 字的保守预检上限，请先精简稿件。');
  // The CLI drops a leading `#` heading from the body because the title goes in separately.
  text = text.replace(/^\uFEFF/, '').trimStart();
  // Copy only the article's own pictures into a private package, under names the CLI can read
  // back; the subprocess never receives the article folder. Image syntax shown inside code stays
  // as written and is not uploaded.
  const images = new Map<string, Buffer>(), named = new Map<string, string>();
  let bytes = 0;
  const packaged = (raw: string) => {
    const candidates = [raw];
    try { const decoded = decodeURIComponent(raw); if (decoded !== raw) candidates.push(decoded); } catch { /* keep the literal name */ }
    for (const candidate of candidates) {
      const local = candidate.replace(/^\.\//, '');
      if (!local || isAbsolute(local) || local.startsWith('\\') || local.split(/[\\/]/).includes('..'))
        throw new Error(`配图「${raw}」不在稿件目录内；请改成稿件目录里的图片或 HTTPS 图片。`);
      const path = join(root, local);
      let info;
      try { info = lstatSync(path); if (!info.isFile() || realpathSync(path) !== path) continue; } catch { continue; }
      const extension = extname(local).toLowerCase();
      if (!imageTypes.has(extension)) throw new Error(`配图「${raw}」的格式不支持；可用 png、jpg、gif、webp、svg 或 bmp。`);
      const known = named.get(path);
      if (known) return known;
      if (!info.size || info.size > 6 * 1024 * 1024) throw new Error(`配图「${raw}」为空或超过 6 MB。`);
      if (images.size >= 30) throw new Error('配图超过 30 张。');
      const data = readFileSync(path);
      bytes += data.length;
      if (bytes > 24 * 1024 * 1024) throw new Error('配图合计超过 24 MB。');
      const name = /^[\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+)*$/u.test(local) && !local.startsWith(packagedImages)
        ? local : packagedImages + (images.size + 1) + extension;
      images.set(name, data); named.set(path, name);
      return name;
    }
    throw new Error(`配图「${raw}」不存在或不在稿件目录内。`);
  };
  const code = codeRanges(text);
  text = text.replace(/!\[([^\]]*)\]\(\s*(<[^<>\n]*>|(?:[^\s()]|\([^\s()]*\))+)(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)/g,
    (whole, alt: string, target: string, index: number) => {
      const ref = target.replace(/^<(.*)>$/, '$1').trim();
      if (inside(code, index) || !ref || cliRemote(ref)) return whole;
      const name = packaged(ref);
      return name === target ? whole : `![${alt}](${name})`;
    });
  const html = codeRanges(text);
  text = text.replace(/(<img\b[^>]*?\bsrc=)(["'])(.*?)\2/gi, (whole, head: string, quote: string, value: string, index: number) => {
    const ref = value.trim();
    if (inside(html, index) || !ref || cliRemote(ref)) return whole;
    return head + quote + packaged(ref) + quote;
  });
  // Whatever the CLI would still treat as a local picture (only code examples by now) resolves against
  // the private package. Refuse one that reaches a real picture outside it: the CLI would upload it.
  const probe = join(tmpdir(), 'perpetua-channel-draft-probe'), ignoredRefs: string[] = [];
  for (const pattern of cliImagePatterns()) for (const match of text.matchAll(pattern)) {
    const ref = match[1]!.trim();
    if (cliRemote(ref) || images.has(ref)) continue;
    const target = resolve(probe, ref);
    if (!target.startsWith(probe + sep) && imageTypes.has(extname(target).toLowerCase()) && existsSync(target))
      throw new Error(`稿件里引用了本机图片「${ref}」，同步会把它上传；请改掉这个路径。`);
    ignoredRefs.push(ref);
  }
  const hash = createHash('sha256').update(JSON.stringify([platform,title,text]));
  for (const [name,data] of images) hash.update(JSON.stringify([name,createHash('sha256').update(data).digest('hex')]));
  return { title, text, images, ignoredRefs, digest: hash.digest('hex') };
}

export async function withChannelDraftFiles<T>(draft: ReturnType<typeof channelDraftPackage>, invoke: (file: string) => Promise<T>) {
  const directory = await mkdtemp(join(tmpdir(), 'perpetua-channel-draft-'));
  try {
    for (const [path,data] of draft.images) {
      const target = join(directory, path);
      await mkdir(dirname(target), { recursive:true });
      await writeFile(target,data,{ mode:0o600 });
    }
    const file = join(directory,'article.md');
    await writeFile(file,draft.text,{ mode:0o600 });
    return await invoke(file);
  } finally { await rm(directory,{ recursive:true,force:true }).catch(() => {}); }
}

function cliJson(bin: string, args: string[], timeout: number, ignoredRefs: readonly string[] = []): Promise<{value:unknown; imageWarning:boolean}> {
  // The bridge needs its own local configuration, not other daemon credentials.
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH','HOME','USERPROFILE','APPDATA','LOCALAPPDATA','SystemRoot','TMPDIR','TEMP','TMP',
    'LANG','LC_ALL','WECHATSYNC_TOKEN','WECHATSYNC_CONFIG_DIR','SYNC_WS_PORT','WECHATSYNC_UPLOAD_TIMEOUT'])
    if (process.env[key] !== undefined) env[key] = process.env[key];
  return new Promise((resolve,reject) => execFile(bin,args,{ env, timeout, maxBuffer:256*1024, encoding:'utf8' },(error,stdout) => {
    // Do not expose raw bridge errors, paths, cookies or auth data to the workbench.
    if (error) return reject(new Error('Wechatsync 没有返回可用的回执。'));
    // The 1.2.x CLI logs local image uploads to stdout even in JSON mode. Only use a complete trailing JSON document.
    const lines = stdout.trim().split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i]!.trimStart().startsWith('{')) continue;
      try {
        const value: unknown = JSON.parse(lines.slice(i).join('\n'));
        const progress = lines.slice(0,i).join('\n').replace(/\x1b\[[0-9;]*m/g,'');
        // A skipped code example is expected; any other skip or failed upload leaves the draft short of a picture.
        const imageWarning = progress.split('\n').some(line => {
          const failed = /^\s*(✗ 失败|⚠ 跳过): (.*)$/.exec(line);
          return failed !== null && !(failed[1] === '⚠ 跳过' && ignoredRefs.some(ref => failed[2]!.startsWith(ref + ' (')));
        });
        return resolve({value,imageWarning});
      } catch { /* not the final JSON document */ }
    }
    reject(new Error('Wechatsync 没有返回 JSON。'));
  }));
}

export async function checkChannelDraftAuth(bin: string, platform: DraftChannel) {
  const auth = await cliJson(bin,['auth',platform,'--json'],20_000)
    .catch(() => { throw new Error('无法连接本机 Wechatsync；检查 CLI、Chrome 扩展和本机配对。'); });
  const status = z.object({ isAuthenticated:z.literal(true) }).safeParse(auth.value);
  if (!status.success) throw new Error('浏览器未登录这个渠道，或当前扩展未启用该渠道。');
}

export async function syncChannelDraft(bin: string, file: string, title: string, platform: DraftChannel, ignoredRefs: readonly string[] = []) {
  const response = await cliJson(bin,['sync',file,'-p',platform,'-t',title,'--json'],120_000,ignoredRefs);
  const result = z.object({ success:z.literal(true),results:z.tuple([z.object({
    platform:draftChannel,success:z.literal(true),draftOnly:z.literal(true),
    postId:z.union([z.string().min(1).max(160),z.number()]).optional(),postUrl:z.string().max(2048).optional(),
  })]) }).parse(response.value).results[0];
  const url = safeDraftUrl(result.postUrl,platform);
  if (result.platform !== platform || (!url && result.postId === undefined)) throw new Error('缺少匹配渠道的草稿回执。');
  return { postId:result.postId === undefined ? null : String(result.postId), url, imageWarning:response.imageWarning };
}

function safeDraftUrl(raw: string | undefined, platform: DraftChannel) {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
    const valid = platform === 'juejin' ? url.hostname === 'juejin.cn' && /^\/editor\/drafts\/[\w-]+\/?$/.test(url.pathname)
      : platform === 'zhihu' ? url.hostname === 'zhuanlan.zhihu.com' && /^\/p\/\d+\/edit\/?$/.test(url.pathname)
      : url.hostname === 'creator.xiaohongshu.com';
    return valid ? url.href : null;
  } catch { return null; }
}

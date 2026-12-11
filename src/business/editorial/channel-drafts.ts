import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';

export const draftChannel = z.enum(['juejin', 'zhihu', 'xiaohongshu']);
export type DraftChannel = z.infer<typeof draftChannel>;
export const channelDraftsMigration = `
CREATE TABLE operations_channel_drafts (
  owner_id TEXT NOT NULL, draft_id TEXT NOT NULL, platform TEXT NOT NULL,
  attempt_id TEXT PRIMARY KEY, digest TEXT NOT NULL, revision INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending_receipt','saved','owner_verified','not_saved')),
  post_id TEXT, url TEXT, image_warning INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
  FOREIGN KEY(owner_id,draft_id) REFERENCES operations_drafts(owner_id,directive_id)
) STRICT;
CREATE UNIQUE INDEX channel_one_pending ON operations_channel_drafts(owner_id,draft_id,platform) WHERE state='pending_receipt';
CREATE INDEX channel_draft_history ON operations_channel_drafts(owner_id,draft_id,platform,digest);
`;

export function channelDraftBin() {
  const bin = process.env.PERPETUA_WECHATSYNC_BIN;
  return bin && isAbsolute(bin) ? bin : undefined;
}

export function channelDraftPackage(directory: string, text: string, title: string, platform: DraftChannel) {
  const root = realpathSync(directory);
  title = [...title.trim()].slice(0, { juejin: 80, zhihu: 100, xiaohongshu: 20 }[platform]).join('');
  if (!title) throw new Error('稿件缺少标题。');
  if (platform === 'xiaohongshu' && text.length > 10_000) throw new Error('小红书长文超过 10,000 字的保守预检上限，请先精简稿件。');
  // Match the local image references recognized by Wechatsync CLI 1.2.0. Copy only
  // those images into a private package; the subprocess never receives the article folder.
  const images = new Map<string, Buffer>();
  let bytes = 0;
  for (const pattern of [/!\[[^\]]*\]\(([^)]+)\)/g, /<img[^>]+src=["']([^"']+)["'][^>]*>/gi]) {
    for (const match of text.matchAll(pattern)) {
      const ref = match[1]!.trim();
      if (/^https:\/\//.test(ref)) continue;
      if (!/^(?:\.\/)?[\p{L}\p{N}_ .()-]+(?:\/[\p{L}\p{N}_ .()-]+)*\.(?:png|jpe?g|webp|gif)$/iu.test(ref)
        || ref.split('/').includes('..')) throw new Error('配图必须是稿件目录内的图片，或 HTTPS 图片。');
      const local = ref.replace(/^\.\//, '');
      if (images.has(local)) continue;
      const path = join(root, local), info = lstatSync(path);
      if (!info.isFile() || realpathSync(path) !== path || !info.size || info.size > 6 * 1024 * 1024
        || images.size >= 30) throw new Error('配图不存在、不在稿件目录内，或超过大小限制。');
      const data = readFileSync(path);
      bytes += data.length;
      if (bytes > 24 * 1024 * 1024) throw new Error('配图合计超过 24 MB。');
      images.set(local, data);
    }
  }
  const hash = createHash('sha256').update(JSON.stringify([platform,title,text]));
  for (const [name,data] of images) hash.update(JSON.stringify([name,createHash('sha256').update(data).digest('hex')]));
  return { title, text, images, digest: hash.digest('hex') };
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

function cliJson(bin: string, args: string[], timeout: number): Promise<{value:unknown; imageWarning:boolean}> {
  // The bridge needs its own local configuration, not other daemon credentials.
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH','HOME','USERPROFILE','APPDATA','LOCALAPPDATA','SystemRoot','TMPDIR','TEMP','TMP',
    'LANG','LC_ALL','WECHATSYNC_TOKEN','WECHATSYNC_CONFIG_DIR','SYNC_WS_PORT','WECHATSYNC_UPLOAD_TIMEOUT'])
    if (process.env[key] !== undefined) env[key] = process.env[key];
  return new Promise((resolve,reject) => execFile(bin,args,{ env, timeout, maxBuffer:256*1024, encoding:'utf8' },(error,stdout) => {
    // Do not expose raw bridge errors, paths, cookies or auth data to the workbench.
    if (error) return reject(new Error('Wechatsync 没有返回可用的回执。'));
    // The 1.2.x CLI logs local image uploads even in JSON mode. Only use a complete trailing JSON document.
    const lines = stdout.trim().split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i]!.trimStart().startsWith('{')) continue;
      try {
        const value: unknown = JSON.parse(lines.slice(i).join('\n'));
        const progress = lines.slice(0,i).join('\n').replace(/\x1b\[[0-9;]*m/g,'');
        return resolve({value,imageWarning:/^\s*(?:✗ 失败|⚠ 跳过):/m.test(progress)});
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

export async function syncChannelDraft(bin: string, file: string, title: string, platform: DraftChannel) {
  const response = await cliJson(bin,['sync',file,'-p',platform,'-t',title,'--json'],120_000);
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

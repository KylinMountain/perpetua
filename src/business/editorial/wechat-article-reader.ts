import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { id } from '../../core/domain.js';
import type { ProjectScope } from '../../core/domain.js';
import { publishScript } from './wechat-publish.js';

const dayMs = 86_400_000;
const responseLimit = 2 * 1024 * 1024;
const calendarDate = z.iso.date();
const count = z.number().int().nonnegative().nullable().optional();
const daySchema = z.object({ stat_date: z.iso.date(), read_user: count, share_user: count, like_user: count,
  comment_count: count, collection_user: count, read_subscribe_user: count });
const responseSchema = z.object({ list: z.array(z.object({ ref_date: z.iso.date(), msgid: z.string().regex(/^\d{1,24}_\d{1,8}$/),
  title: z.string().max(512), content_url: z.string().max(2048).optional(), detail_list: z.array(daySchema).max(30),
})).max(500), is_delay: z.union([z.boolean(), z.enum(['true', 'false'])]).optional() });

export type WechatSnapshot = {
  endpoint: 'datacube/getarticletotaldetail'; freshness: 'current' | 'delayed' | 'unreported'; articles: {
    articleId: string; title: string; publicUrl: string | null; days: { on: string; readUsers: number | null; shareUsers: number | null;
      likeUsers: number | null; commentCount: number | null; collectionUsers: number | null; subscribedUsers: number | null }[];
  }[];
};
export type WechatReadResult = { status: 'observed'; sourceDigest: string; snapshot: WechatSnapshot }
  | { status: 'unavailable'; reason: string; providerCode?: number };
export type WechatReader = { accountId: string; readonly busy?: boolean;
  read: (publishedOn: string, now: number, stopping?: AbortSignal) => Promise<WechatReadResult> };
export type WechatReaderFor = (projectId: string, accountId: string) => WechatReader | undefined;
export const resolveWechatReader = (configured: WechatReader | WechatReaderFor | undefined, projectId: string, accountId: string) =>
  typeof configured === 'function' ? configured(projectId, accountId) : configured?.accountId === accountId ? configured : undefined;
export const wechatAppId = z.string().regex(/^wx[a-zA-Z0-9]{16}$/);
export type WechatReadGrant = ProjectScope & { accountId: string; publishedOn: string; version: number };

export function validWechatReadDate(publishedOn: string, now: number): boolean {
  return calendarDate.safeParse(publishedOn).success && publishedOn >= '2025-11-01'
    && publishedOn < new Date(now + 8 * 3_600_000).toISOString().slice(0, 10);
}

function articleUrl(raw?: string): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.origin === 'https://mp.weixin.qq.com' && !url.username && !url.password
      && (url.pathname === '/s' || url.pathname.startsWith('/s/')) ? url.href : null;
  } catch { return null; }
}

export function wechatReader(accountId: string, token: string, fetcher = fetch): WechatReader {
  id.parse(accountId);
  if (!/^[A-Za-z0-9._-]{1,2048}$/.test(token)) throw new Error('Invalid WeChat access token format');
  const url = new URL('https://api.weixin.qq.com/datacube/getarticletotaldetail');
  url.searchParams.set('access_token', token);
  return createReader(accountId, (day, signal) => fetcher(url, { method: 'POST', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ begin_date: day, end_date: day }) }));
}

export function wechatReaderOnHost(accountId: string, host: string, stillCurrent: () => boolean, ssh = 'ssh'): WechatReader {
  wechatAppId.parse(accountId);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(host)) throw new Error('Invalid WeChat host alias');
  return createReader(accountId, async (day, signal) => {
    const script = await readFile(publishScript);
    if (!stillCurrent()) return Response.json({ hostError: 'wechat_host_changed' });
    const body = await new Promise<string>((resolve, reject) => {
      const process = execFile(ssh, ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '--', host,
        'python3', '-', '--read-stats', accountId, day], { signal, maxBuffer: responseLimit },
        (error, stdout) => error ? reject(error) : resolve(stdout));
      process.stdin?.on('error', () => {});
      process.stdin?.end(script);
    });
    return stillCurrent() ? new Response(body) : Response.json({ hostError: 'wechat_host_changed' });
  }, 45_000);
}

function createReader(accountId: string, request: (publishedOn: string, signal: AbortSignal) => Promise<Response>,
  timeoutMs = 10_000): WechatReader {
  let reading = false;
  return { accountId, get busy() { return reading; }, async read(publishedOn, now, stopping) {
    if (!validWechatReadDate(publishedOn, now)) return { status: 'unavailable', reason: 'wechat_read_date_invalid' };
    if (reading) return { status: 'unavailable', reason: 'wechat_reader_busy' };
    reading = true;
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = stopping ? AbortSignal.any([stopping, timeout]) : timeout;
      const response = await request(publishedOn, signal);
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        return { status: 'unavailable', reason: 'wechat_http_error' };
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > responseLimit) return { status: 'unavailable', reason: 'wechat_response_too_large' };
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      const raw: unknown = JSON.parse(bytes.toString('utf8'));
      const hostError = z.object({ hostError: z.enum(['wechat_host_account_mismatch', 'wechat_host_changed',
        'wechat_read_date_invalid', 'wechat_host_request_failed']) }).safeParse(raw);
      if (hostError.success) return { status: 'unavailable', reason: hostError.data.hostError };
      const error = z.object({ errcode: z.number().int() }).safeParse(raw);
      if (error.success && error.data.errcode !== 0) {
        return { status: 'unavailable', reason: 'wechat_provider_error', providerCode: error.data.errcode };
      }
      const parsed = responseSchema.parse(raw);
      const lastDay = new Date(Date.parse(publishedOn) + 29 * dayMs).toISOString().slice(0, 10);
      const ids = new Set<string>();
      const articles = parsed.list.map(item => {
        if (item.ref_date !== publishedOn || ids.has(item.msgid)) throw new Error('Unexpected article identity');
        ids.add(item.msgid);
        const seenDates = new Set<string>();
        const days = item.detail_list.map(day => {
          if (day.stat_date < publishedOn || day.stat_date > lastDay || seenDates.has(day.stat_date)
            || !validWechatReadDate(day.stat_date, now)) throw new Error('Unexpected cumulative window');
          seenDates.add(day.stat_date);
          return { on: day.stat_date, readUsers: day.read_user ?? null, shareUsers: day.share_user ?? null,
            likeUsers: day.like_user ?? null, commentCount: day.comment_count ?? null,
            collectionUsers: day.collection_user ?? null, subscribedUsers: day.read_subscribe_user ?? null };
        }).sort((a, b) => a.on.localeCompare(b.on));
        return { articleId: item.msgid, title: item.title, publicUrl: articleUrl(item.content_url), days };
      }).sort((a, b) => a.articleId.localeCompare(b.articleId));
      const freshness = parsed.is_delay === undefined ? 'unreported'
        : parsed.is_delay === true || parsed.is_delay === 'true' ? 'delayed' : 'current';
      return { status: 'observed', sourceDigest: createHash('sha256').update(bytes).digest('hex'),
        snapshot: { endpoint: 'datacube/getarticletotaldetail', freshness, articles } };
    } catch {
      // Never log the URL, token, or provider response body.
      return { status: 'unavailable', reason: 'wechat_response_unavailable' };
    } finally {
      reading = false;
    }
  } };
}

export function wechatGrant(db: DatabaseSync, scope: ProjectScope, accountId: string) {
  return db.prepare(`SELECT g.version FROM wechat_article_read_grants g JOIN projects p ON p.owner_id=g.owner_id AND p.id=g.project_id
    WHERE g.owner_id=? AND g.project_id=? AND g.account_id=? AND g.revoked_at IS NULL AND p.state IN ('active','paused')`)
    .get(scope.ownerId, scope.projectId, accountId);
}

export function saveWechatRead(db: DatabaseSync, read: WechatReadGrant, result: Extract<WechatReadResult, { status: 'observed' }>, now: number) {
  const { ownerId, projectId, accountId, publishedOn } = read;
  const snapshot = JSON.stringify(result.snapshot);
  const digest = createHash('sha256').update(snapshot).digest('hex');
  const previous = db.prepare(`SELECT sequence,revision,snapshot_digest FROM wechat_article_reads WHERE owner_id=? AND account_id=?
    AND published_on=? ORDER BY revision DESC LIMIT 1`).get(ownerId, accountId, publishedOn);
  if (previous?.snapshot_digest === digest) return { changed: false, sequence: Number(previous.sequence), revision: Number(previous.revision) };
  const revision = Number(previous?.revision ?? 0) + 1;
  const record = db.prepare(`INSERT INTO wechat_article_reads(owner_id,project_id,account_id,published_on,revision,captured_at,
    source_digest,snapshot_digest,snapshot) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(ownerId, projectId, accountId, publishedOn, revision, now, result.sourceDigest, digest, snapshot);
  return { changed: true, sequence: Number(record.lastInsertRowid), revision };
}

export function wechatReadHistory(db: DatabaseSync, ownerId: string, after: number, limit: number) {
  return db.prepare(`SELECT sequence,project_id AS projectId,account_id AS accountId,published_on AS publishedOn,revision,
    captured_at AS capturedAt,source_digest AS sourceDigest,snapshot FROM wechat_article_reads
    WHERE owner_id=? AND sequence>? ORDER BY sequence LIMIT ?`).all(ownerId, after, limit).map(row => ({ ...row,
      snapshot: JSON.parse(String(row.snapshot)) as WechatSnapshot }));
}

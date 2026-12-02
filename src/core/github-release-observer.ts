import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { timeAfter } from './domain.js';
import type { FixtureSourceEvent, OwnerCommand, ProjectScope } from './domain.js';
import { setFixtureSourceGrant } from './fixture-sources.js';
import type { Governance } from './governance.js';

const pageSize = 10;
const maxPages = 3;
const maxResponseBytes = 2 * 1024 * 1024;
const pollTimeoutMs = 15_000;
const leaseMs = 30_000;
const pageSchema = z.array(z.object({
  id: z.number().int().positive(), tag_name: z.string().min(1).max(512), draft: z.boolean(),
  prerelease: z.boolean(), published_at: z.iso.datetime().nullable(),
})).max(pageSize);

type Config = Extract<OwnerCommand, { type: 'ConfigureGitHubReleaseSource' }>['payload'];
type Reading = Omit<FixtureSourceEvent, 'sequence'>;
export type GitHubPollClaim = ProjectScope & {
  sourceId: string; repository: string; token: string; baseline: boolean; etag: string | null; knownIds: string[];
};
export type GitHubPollResult = { kind: 'observed'; readings: Reading[]; etag: string | null }
  | { kind: 'unchanged' | 'gap' | 'unavailable' }
  | { kind: 'rate_limited'; retryAt: number };

export function githubReleaseSource(db: DatabaseSync, ownerId: string, sourceId: string) {
  return db.prepare(`SELECT repository,project_id,health FROM github_release_sources WHERE owner_id=? AND source_id=?`)
    .get(ownerId, sourceId);
}

export function configureGitHubReleaseSource(db: DatabaseSync, scope: ProjectScope, config: Config, now: number) {
  const { ownerId, projectId } = scope;
  const { sourceId, repository, intervalMs, maxAgeMs } = config;
  const current = githubReleaseSource(db, ownerId, sourceId);
  if (current && (current.repository !== repository || current.project_id !== projectId)) return false;
  if (!current && db.prepare('SELECT 1 FROM fixture_sources WHERE owner_id=? AND id=?').get(ownerId, sourceId)) return false;
  setFixtureSourceGrant(db, scope, sourceId, maxAgeMs);
  db.prepare(`INSERT INTO github_release_sources (owner_id,source_id,project_id,repository,interval_ms,next_poll_at)
    VALUES (?,?,?,?,?,?) ON CONFLICT(owner_id,source_id) DO UPDATE SET interval_ms=excluded.interval_ms,
      next_poll_at=CASE WHEN health='revoked' THEN excluded.next_poll_at ELSE next_poll_at END,
      claim_token=NULL,claim_expires_at=NULL,
      etag=CASE WHEN health='revoked' THEN NULL ELSE etag END,
      baseline_pending=CASE WHEN health='revoked' THEN 1 ELSE baseline_pending END,
      health=CASE WHEN health='revoked' THEN 'waiting' ELSE health END`).run(ownerId, sourceId, projectId, repository, intervalMs, now);
  return true;
}

export function claimGitHubReleasePoll(db: DatabaseSync, ownerId: string, now: number): GitHubPollClaim | undefined {
  const row = db.prepare(`SELECT s.owner_id AS ownerId,s.project_id AS projectId,s.source_id AS sourceId,
      s.repository,s.etag,s.baseline_pending AS baseline
    FROM github_release_sources s JOIN fixture_source_grants g
      ON g.owner_id=s.owner_id AND g.source_id=s.source_id AND g.project_id=s.project_id
    JOIN projects p ON p.owner_id=s.owner_id AND p.id=s.project_id AND p.state IN ('active','paused')
    WHERE s.owner_id=? AND s.health<>'revoked' AND s.next_poll_at<=? AND (s.claim_expires_at IS NULL OR s.claim_expires_at<=?)
      AND NOT EXISTS (SELECT 1 FROM github_release_sources throttle WHERE throttle.rate_limited_until>?)
      AND NOT EXISTS (SELECT 1 FROM github_release_sources busy WHERE busy.claim_expires_at>?)
    ORDER BY s.next_poll_at,s.source_id LIMIT 1`).get(ownerId, now, now, now, now) as
    (Omit<GitHubPollClaim, 'token' | 'knownIds' | 'baseline'> & { baseline: number }) | undefined;
  if (!row) return;
  const token = randomUUID();
  db.prepare(`UPDATE github_release_sources SET claim_token=?,claim_expires_at=? WHERE owner_id=? AND source_id=?`)
    .run(token, timeAfter(now, leaseMs), row.ownerId, row.sourceId);
  const knownIds = db.prepare(`SELECT event_id FROM fixture_source_inbox WHERE owner_id=? AND source_id=?
    ORDER BY source_sequence DESC LIMIT 100`).all(row.ownerId, row.sourceId).map(item => String(item.event_id));
  return { ...row, token, knownIds, baseline: row.baseline === 1 };
}

export function githubReleasePollIsCurrent(db: DatabaseSync, claim: GitHubPollClaim, now: number) {
  return !!db.prepare(`SELECT 1 FROM github_release_sources
    WHERE owner_id=? AND source_id=? AND project_id=? AND claim_token=? AND claim_expires_at>?`)
    .get(claim.ownerId, claim.sourceId, claim.projectId, claim.token, now);
}

export function finishGitHubReleasePoll(db: DatabaseSync, claim: GitHubPollClaim, result: GitHubPollResult, now: number) {
  const { ownerId, sourceId, projectId, token } = claim;
  const health = result.kind === 'observed' || result.kind === 'unchanged' ? 'healthy' : result.kind;
  const limitedUntil = result.kind === 'rate_limited' ? result.retryAt : null;
  const etag = result.kind === 'observed' ? result.etag : health === 'gap' ? null : claim.etag;
  return db.prepare(`UPDATE github_release_sources SET claim_token=NULL,claim_expires_at=NULL,
      health=?,last_checked_at=?,next_poll_at=max(?,min(?+interval_ms,?)),etag=?,
      baseline_pending=CASE WHEN ?='healthy' THEN 0 ELSE baseline_pending END,rate_limited_until=?
    WHERE owner_id=? AND source_id=? AND project_id=? AND claim_token=? AND claim_expires_at>?
      AND EXISTS (SELECT 1 FROM fixture_source_grants g WHERE g.owner_id=? AND g.source_id=? AND g.project_id=?)`)
    .run(health, now, limitedUntil ?? 0, now, Number.MAX_SAFE_INTEGER, etag, health, limitedUntil,
      ownerId, sourceId, projectId, token, now, ownerId, sourceId, projectId).changes !== 0;
}

async function boundedPage(response: Response) {
  const chunks: Uint8Array[] = [];
  let received = 0;
  if (!response.body) throw new Error('Missing GitHub response body');
  for await (const chunk of response.body) {
    received += chunk.length;
    if (received > maxResponseBytes) throw new Error('GitHub response exceeded byte limit');
    chunks.push(chunk);
  }
  return pageSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

function providerRetryAt(response: Response, now: number): number | undefined {
  if (response.status !== 429 && response.status !== 403) return;
  const after = response.headers.get('retry-after');
  const remaining = response.headers.get('x-ratelimit-remaining');
  const reset = response.headers.get('x-ratelimit-reset');
  const afterMs = after && /^\d+$/.test(after) ? Number(after) * 1_000 : 0;
  const resetAt = remaining === '0' && reset && /^\d+$/.test(reset) ? Number(reset) * 1_000 : 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(now + 60_000, now + afterMs, resetAt));
}

export async function pollGitHubReleases(claim: GitHubPollClaim, stopping: AbortSignal, fetcher = fetch,
  clock = Date.now, current = () => true): Promise<GitHubPollResult> {
  const signal = AbortSignal.any([stopping, AbortSignal.timeout(pollTimeoutMs)]);
  const known = new Set(claim.knownIds);
  const readings: Reading[] = [];
  const seen = new Set<string>();
  let etag: string | null = null;
  try {
    for (let page = 1; page <= maxPages; page++) {
      if (!current()) return { kind: 'unavailable' };
      signal.throwIfAborted();
      const endpoint = new URL(`https://api.github.com/repos/${claim.repository}/releases`);
      endpoint.search = new URLSearchParams({ per_page: String(pageSize), page: String(page) }).toString();
      const response = await fetcher(endpoint, { method: 'GET', redirect: 'error', signal, headers: {
        Accept: 'application/vnd.github+json', 'User-Agent': 'Perpetua-Employee', 'X-GitHub-Api-Version': '2022-11-28',
        ...(page === 1 && claim.etag ? { 'If-None-Match': claim.etag } : {}),
      } });
      if (response.status === 304 && page === 1 && claim.etag) return { kind: 'unchanged' };
      if (!response.ok) {
        await response.body?.cancel();
        const retryAt = providerRetryAt(response, clock());
        return retryAt === undefined ? { kind: 'unavailable' } : { kind: 'rate_limited', retryAt };
      }
      if (page === 1) {
        const value = response.headers.get('etag');
        etag = value && /^(?:W\/)?"[^"\x00-\x20\x7f]{1,250}"$/.test(value) ? value : null;
      }
      let overlap = false;
      for (const release of await boundedPage(response)) {
        if (release.draft || !release.published_at) continue;
        const eventId = `gh-release-${release.id}`;
        if (known.has(eventId)) { overlap = true; continue; }
        if (seen.has(eventId)) continue;
        const observedAt = Date.parse(release.published_at);
        if (!Number.isSafeInteger(observedAt) || observedAt < 0 || observedAt > clock()) throw new Error('Invalid release date');
        seen.add(eventId);
        const text = JSON.stringify({ kind: 'github_release', repository: claim.repository, id: release.id,
          tag: release.tag_name, prerelease: release.prerelease, publishedAt: release.published_at });
        readings.push({ schemaVersion: 1, eventId, observedAt, text, evidenceDigest: createHash('sha256').update(text).digest('hex') });
      }
      const hasNext = /(?:^|,)\s*<[^>]+>\s*;\s*rel="next"/i.test(response.headers.get('link') ?? '');
      if (claim.baseline || overlap || !hasNext) {
        readings.sort((left, right) => left.observedAt - right.observedAt || left.eventId.localeCompare(right.eventId));
        return { kind: 'observed', readings, etag };
      }
    }
    return { kind: 'gap' };
  } catch {
    return { kind: 'unavailable' };
  }
}

export async function observeGitHubReleases(governance: Governance, ownerId: string, stopping: AbortSignal, fetcher = fetch,
  clock = Date.now): Promise<boolean> {
  if (stopping.aborted) return false;
  const claim = governance.claimGitHubReleasePoll(ownerId);
  if (!claim) return false;
  const revoked = new AbortController();
  const watcher = setInterval(() => {
    try {
      if (!governance.githubReleasePollIsCurrent(claim)) revoked.abort();
    } catch {
      revoked.abort();
    }
  }, 100);
  try {
    const result = await pollGitHubReleases(claim, AbortSignal.any([stopping, revoked.signal]), fetcher, clock,
      () => governance.githubReleasePollIsCurrent(claim));
    if (!stopping.aborted && !revoked.signal.aborted) governance.submitGitHubReleasePoll(claim, result);
  } finally {
    clearInterval(watcher);
  }
  return true;
}

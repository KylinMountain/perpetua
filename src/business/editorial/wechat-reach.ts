import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { OwnerCommand, ProjectScope } from '../../core/domain.js';
import { decimalHalf, twiceMedian } from './publication-reach.js';
import { validWechatReadDate, wechatGrant } from './wechat-article-reader.js';
import type { WechatSnapshot } from './wechat-article-reader.js';

type Request = Extract<OwnerCommand, { type: 'DiagnoseWechatArticleReach' }>['payload'];
const dayMs = 86_400_000;

function evidenceFor(db: DatabaseSync, scope: ProjectScope, accountId: string, selector: Request['target'], windowDays: number, now: number) {
  const statisticDay = new Date(Date.parse(selector.publishedOn) + (windowDays - 1) * dayMs).toISOString().slice(0, 10);
  const row = db.prepare(`SELECT sequence,revision,source_digest,snapshot FROM wechat_article_reads
    WHERE owner_id=? AND project_id=? AND account_id=? AND published_on=? ORDER BY revision DESC LIMIT 1`)
    .get(scope.ownerId, scope.projectId, accountId, selector.publishedOn);
  const snapshot = row ? JSON.parse(String(row.snapshot)) as WechatSnapshot : undefined;
  const article = snapshot?.articles.find(item => item.articleId === selector.articleId);
  const reading = article?.days.find(item => item.on === statisticDay);
  const quality = !validWechatReadDate(statisticDay, now) ? 'not_mature' : !snapshot ? 'snapshot_missing'
    : snapshot.freshness !== 'current' ? snapshot.freshness : !article ? 'article_missing'
    : !reading ? 'statistic_day_missing' : reading.readUsers === null ? 'read_users_unknown' : 'known';
  return { ...selector, statisticDay, quality, title: article?.title ?? null,
    readUsers: quality === 'known' ? reading?.readUsers ?? null : null, sourceDigest: row?.source_digest ?? null,
    sourceSequence: row?.sequence ?? null, sourceRevision: row?.revision ?? null };
}

export function diagnoseWechatReach(db: DatabaseSync, scope: ProjectScope, request: Request, now: number) {
  const { ownerId, projectId } = scope;
  const { accountId, windowDays, target, cohortEvidenceDigest, expectedRevision } = request;
  if (!wechatGrant(db, scope, accountId)) return { reason: 'wechat_read_not_granted' } as const;
  if (!validWechatReadDate(target.publishedOn, now)) return { reason: 'wechat_reach_target_invalid' } as const;
  const seen = new Set([target.articleId]);
  for (const item of request.baseline) {
    if (!validWechatReadDate(item.publishedOn, now) || item.publishedOn >= target.publishedOn || seen.has(item.articleId)) {
      return { reason: 'wechat_reach_baseline_invalid' } as const;
    }
    seen.add(item.articleId);
  }
  const key = [ownerId, accountId, target.publishedOn, target.articleId, windowDays];
  const previous = db.prepare(`SELECT revision,digest FROM wechat_reach_reports WHERE owner_id=? AND account_id=? AND published_on=?
    AND article_id=? AND window_days=? ORDER BY revision DESC LIMIT 1`).get(...key);
  if (expectedRevision !== Number(previous?.revision ?? 0)) return { reason: 'wechat_reach_revision_conflict' } as const;
  const current = evidenceFor(db, scope, accountId, target, windowDays, now);
  const baseline = [...request.baseline].sort((left, right) => left.publishedOn.localeCompare(right.publishedOn)
    || left.articleId.localeCompare(right.articleId)).map(item => evidenceFor(db, scope, accountId, item, windowDays, now));
  const median = twiceMedian(baseline.map(item => item.readUsers));
  const difference = current.readUsers === null || median === null ? null : BigInt(current.readUsers) * 2n - median;
  const state = difference === null ? 'insufficient_evidence' : difference < 0n ? 'below_baseline' : 'at_or_above_baseline';
  const gaps = [];
  if (current.quality !== 'known') gaps.push('target_read_users_unavailable');
  if (median === null) gaps.push('insufficient_known_baseline');
  if (baseline.some(item => item.quality !== 'known')) gaps.push('baseline_coverage_incomplete');
  if (state === 'below_baseline') gaps.push('comparable_exposure_unavailable', 'comparable_click_through_unavailable');
  const report = { method: 'wechat.cumulative-read-users.v1', state, unit: 'read_users', windowDays, cohortEvidenceDigest,
    medianReadUsers: median === null ? null : decimalHalf(median), differenceReadUsers: difference === null ? null : decimalHalf(difference),
    knownBaselines: baseline.filter(item => item.readUsers !== null).length, gaps, target: current, baseline };
  const snapshot = JSON.stringify(report);
  const digest = createHash('sha256').update(snapshot).digest('hex');
  if (previous?.digest === digest) return { unchanged: true } as const;
  const revision = expectedRevision + 1;
  db.prepare(`INSERT INTO wechat_reach_reports(owner_id,project_id,account_id,article_id,published_on,window_days,revision,digest,recorded_at,report)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(ownerId, projectId, accountId, target.articleId, target.publishedOn, windowDays, revision, digest, now, snapshot);
  return { revision, digest } as const;
}

export function wechatReachReports(db: DatabaseSync, ownerId: string, after: number, limit: number, recent = false) {
  const rows = db.prepare(`SELECT sequence,project_id AS projectId,account_id AS accountId,article_id AS articleId,published_on AS publishedOn,
    revision,digest,recorded_at AS recordedAt,report FROM wechat_reach_reports WHERE owner_id=? AND sequence>? ORDER BY sequence ${recent ? 'DESC' : 'ASC'} LIMIT ?`)
    .all(ownerId, after, limit);
  return (recent ? rows.reverse() : rows).map(row => ({ ...row, report: JSON.parse(String(row.report)) }));
}

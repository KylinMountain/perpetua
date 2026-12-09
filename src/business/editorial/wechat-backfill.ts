import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { timeAfter } from '../../core/domain.js';
import type { OwnerCommand, ProjectScope } from '../../core/domain.js';
import { validWechatReadDate, wechatGrant } from './wechat-article-reader.js';
import type { WechatReadGrant, WechatReadResult } from './wechat-article-reader.js';

type Schedule = Extract<OwnerCommand, { type: 'ScheduleWechatBackfill' }>['payload'];
export type WechatBackfillClaim = WechatReadGrant & { backfillId: string; endOn: string; token: string; attempts: number };
const retryDelays = [30_000, 120_000];
const dayMs = 86_400_000;

export function scheduleWechatBackfill(db: DatabaseSync, scope: ProjectScope, schedule: Schedule, now: number) {
  const { beginOn, endOn, accountId, backfillId } = schedule;
  if (!validWechatReadDate(beginOn, now) || !validWechatReadDate(endOn, now) || beginOn > endOn) return 'wechat_backfill_range_invalid';
  const grant = wechatGrant(db, scope, accountId);
  if (!grant) return 'wechat_read_not_granted';
  const stored = db.prepare(`INSERT INTO wechat_read_backfills(owner_id,project_id,id,account_id,grant_version,begin_on,end_on,next_on,state,due_at,created_at)
    VALUES (?,?,?,?,?,?,?,?,'pending',?,?) ON CONFLICT DO NOTHING`).run(scope.ownerId, scope.projectId, backfillId, accountId,
    grant.version, beginOn, endOn, beginOn, now, now);
  return stored.changes ? undefined : 'wechat_backfill_exists';
}

export function claimWechatBackfill(db: DatabaseSync, ownerId: string, now: number,
  canRead: (projectId: string, accountId: string) => boolean): WechatBackfillClaim | undefined {
  const rows = db.prepare(`SELECT q.owner_id AS ownerId,q.project_id AS projectId,q.id AS backfillId,q.account_id AS accountId,
      q.grant_version AS version,q.next_on AS publishedOn,q.end_on AS endOn,q.attempts
    FROM wechat_read_backfills q JOIN wechat_article_read_grants g ON g.owner_id=q.owner_id AND g.project_id=q.project_id
      AND g.account_id=q.account_id AND g.version=q.grant_version AND g.revoked_at IS NULL
    JOIN projects p ON p.owner_id=q.owner_id AND p.id=q.project_id AND p.state IN ('active','paused')
    WHERE q.owner_id=? AND q.state='pending' AND q.due_at<=?
      AND (q.claim_expires_at IS NULL OR q.claim_expires_at<=?)
      AND NOT EXISTS (SELECT 1 FROM wechat_read_backfills active WHERE active.owner_id=q.owner_id AND active.account_id=q.account_id
        AND active.claim_expires_at>?)
    ORDER BY q.due_at,q.sequence`).iterate(ownerId, now, now, now);
  let row: Omit<WechatBackfillClaim, 'token'> | undefined;
  for (const candidate of rows) {
    if (!canRead(String(candidate.projectId), String(candidate.accountId))) continue;
    row = candidate as Omit<WechatBackfillClaim, 'token'>;
    break;
  }
  if (!row) return;
  const token = randomUUID();
  db.prepare(`UPDATE wechat_read_backfills SET claim_token=?,claim_expires_at=? WHERE owner_id=? AND project_id=? AND id=?`)
    .run(token, timeAfter(now, 60_000), ownerId, row.projectId, row.backfillId);
  return { ...row, token };
}

export function finishWechatBackfill(db: DatabaseSync, claim: WechatBackfillClaim, result: WechatReadResult, now: number) {
  if (wechatGrant(db, claim, claim.accountId)?.version !== claim.version) return;
  let reason: string | null = null;
  if (result.status === 'unavailable') reason = result.reason;
  else if (result.snapshot.freshness !== 'current') reason = `wechat_data_${result.snapshot.freshness}`;
  else if (result.snapshot.articles.some(article => !article.days.length || article.days.some(day => day.readUsers === null))) {
    reason = 'wechat_read_users_missing';
  }
  const completedDay = reason === null;
  const attempts = completedDay ? 0 : claim.attempts + 1;
  const providerCode = result.status === 'unavailable' ? result.providerCode ?? null : null;
  const delay = retryDelays[attempts - 1];
  const blocked = !completedDay && (delay === undefined || (providerCode !== null && [40001, 41001, 42001, 48001].includes(providerCode)));
  const state = completedDay && claim.publishedOn === claim.endOn ? 'completed' : blocked ? 'blocked' : 'pending';
  const nextOn = completedDay && state !== 'completed'
    ? new Date(Date.parse(claim.publishedOn) + dayMs).toISOString().slice(0, 10) : claim.publishedOn;
  const dueAt = timeAfter(now, completedDay ? 1_000 : delay ?? 0);
  const updated = db.prepare(`UPDATE wechat_read_backfills SET state=?,next_on=?,attempts=?,last_reason=?,provider_code=?,checked_at=?,
      due_at=?,claim_token=NULL,claim_expires_at=NULL WHERE owner_id=? AND project_id=? AND id=? AND state='pending'
      AND claim_token=? AND claim_expires_at>? AND next_on=?`)
    .run(state, nextOn, attempts, reason, providerCode, now, dueAt, claim.ownerId, claim.projectId, claim.backfillId,
      claim.token, now, claim.publishedOn);
  return updated.changes ? { state, reason, providerCode } : undefined;
}

export function cancelWechatBackfillsForGrant(db: DatabaseSync, scope: ProjectScope, accountId: string) {
  return db.prepare(`UPDATE wechat_read_backfills SET state='cancelled',last_reason='wechat_grant_changed',provider_code=NULL,
    claim_token=NULL,claim_expires_at=NULL WHERE owner_id=? AND project_id=? AND account_id=? AND state IN ('pending','blocked')`)
    .run(scope.ownerId, scope.projectId, accountId).changes;
}

export function wechatBackfillHistory(db: DatabaseSync, ownerId: string, after: number, limit: number) {
  return db.prepare(`SELECT sequence,project_id AS projectId,id AS backfillId,account_id AS accountId,begin_on AS beginOn,
    end_on AS endOn,next_on AS nextOn,state,CASE WHEN state='pending' THEN due_at END AS dueAt,attempts,last_reason AS lastReason,
    provider_code AS providerCode,checked_at AS checkedAt,created_at AS createdAt FROM wechat_read_backfills
    WHERE owner_id=? AND sequence>? ORDER BY sequence LIMIT ?`).all(ownerId, after, limit);
}

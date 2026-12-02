import type { DatabaseSync } from 'node:sqlite';
import { timeAfter } from './domain.js';
import type { OwnerCommand } from './domain.js';
import { pendingOwnerDecisions } from './owner-reports.js';

type Settings = Extract<OwnerCommand, { type: 'ConfigureOwnerAttention' }>['payload'];
export type AttentionPolicy = {
  owner_id: string; interval_ms: number; time_zone: string; quiet_start: number | null;
  quiet_end: number | null; daily_limit: number; max_decisions: number;
};
const minuteMs = 60_000;
const searchMinutes = 48 * 60;

export function formatter(timeZone: string) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
}

export function localTime(format: Intl.DateTimeFormat, at: number) {
  const parts = Object.fromEntries(format.formatToParts(at).map(part => [part.type, part.value]));
  return { day: parts.year + '-' + parts.month + '-' + parts.day, minute: Number(parts.hour) * 60 + Number(parts.minute) };
}

export function isQuiet(policy: AttentionPolicy, minute: number) {
  const { quiet_start: start, quiet_end: end } = policy;
  if (start === null || end === null) return false;
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

function nextOpenMinute(format: Intl.DateTimeFormat, policy: AttentionPolicy, now: number, skipDay?: string) {
  const minuteStart = now - now % minuteMs;
  for (let offset = 1; offset <= searchMinutes; offset++) {
    const at = timeAfter(minuteStart, offset * minuteMs);
    const local = localTime(format, at);
    if (local.day !== skipDay && !isQuiet(policy, local.minute)) return at;
  }
  return timeAfter(now, policy.interval_ms);
}

export function attentionCount(db: DatabaseSync, ownerId: string, now: number, format: Intl.DateTimeFormat, day: string) {
  const cutoff = now - searchMinutes * minuteMs;
  return db.prepare(`SELECT created_at FROM owner_attention_digests WHERE owner_id=? AND created_at>?
    UNION ALL SELECT created_at FROM secretary_feed WHERE owner_id=? AND kind='immediate' AND created_at>?`)
    .all(ownerId, cutoff, ownerId, cutoff).filter(row => localTime(format, Number(row.created_at)).day === day).length;
}

export function configureOwnerAttention(db: DatabaseSync, ownerId: string, settings: Settings, now: number) {
  let timeZone: string;
  try {
    timeZone = formatter(settings.timeZone).resolvedOptions().timeZone;
  } catch {
    return 'invalid_attention_time_zone';
  }
  if (settings.quietHours && settings.quietHours.startMinute === settings.quietHours.endMinute) {
    return 'invalid_attention_quiet_hours';
  }
  if (settings.secretary && settings.secretary.morningMinute >= settings.secretary.eveningMinute) {
    return 'invalid_secretary_schedule';
  }
  if (settings.secretary) {
    db.prepare(`INSERT INTO secretary_preferences VALUES (?,?,?) ON CONFLICT(owner_id) DO UPDATE
      SET morning_minute=excluded.morning_minute,evening_minute=excluded.evening_minute`)
      .run(ownerId, settings.secretary.morningMinute, settings.secretary.eveningMinute);
  }
  db.prepare(`INSERT INTO owner_attention_policies VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(owner_id) DO UPDATE SET interval_ms=excluded.interval_ms,time_zone=excluded.time_zone,
      quiet_start=excluded.quiet_start,quiet_end=excluded.quiet_end,daily_limit=excluded.daily_limit,
      max_decisions=excluded.max_decisions,next_at=excluded.next_at`)
    .run(ownerId, settings.intervalMs, timeZone, settings.quietHours?.startMinute ?? null,
      settings.quietHours?.endMinute ?? null, settings.dailyLimit, settings.maxDecisionsPerDigest, now);
}

export function ownerAttentionDigests(db: DatabaseSync, ownerId: string, after: number, limit: number, recent = false) {
  const rows = db.prepare(`SELECT sequence,created_at AS createdAt,local_day AS localDay,snapshot
    FROM owner_attention_digests WHERE owner_id=? AND sequence>? ORDER BY sequence ${recent ? 'DESC' : 'ASC'} LIMIT ?`)
    .all(ownerId, after, limit);
  return (recent ? rows.reverse() : rows).map(row => ({
      sequence: row.sequence, createdAt: row.createdAt, localDay: row.localDay, decisions: JSON.parse(String(row.snapshot)),
    }));
}

export function produceOwnerAttention(db: DatabaseSync, now: number): boolean {
  const policy = db.prepare(`SELECT * FROM owner_attention_policies
    WHERE daily_limit>0 AND next_at<=? AND next_at<9007199254740991 ORDER BY next_at,owner_id LIMIT 1`).get(now) as AttentionPolicy | undefined;
  if (!policy) return false;
  const { owner_id: ownerId } = policy;
  const advance = db.prepare('UPDATE owner_attention_policies SET next_at=? WHERE owner_id=?');
  const format = formatter(policy.time_zone);
  const local = localTime(format, now);
  if (attentionCount(db, ownerId, now, format, local.day) >= policy.daily_limit) {
    advance.run(nextOpenMinute(format, policy, now, local.day), ownerId);
    return false;
  }
  if (isQuiet(policy, local.minute)) {
    advance.run(nextOpenMinute(format, policy, now), ownerId);
    return false;
  }
  const wasSeen = db.prepare(`SELECT 1 FROM owner_attention_seen WHERE owner_id=? AND project_id=? AND publication_id=? AND digest=?`);
  const decisions = pendingOwnerDecisions(db, ownerId, now)
    .filter(item => !wasSeen.get(ownerId, item.projectId, item.publicationId, item.digest)).slice(0, policy.max_decisions);
  if (decisions.length) {
    db.prepare(`INSERT INTO owner_attention_digests (owner_id,created_at,local_day,snapshot) VALUES (?,?,?,?)`)
      .run(ownerId, now, local.day, JSON.stringify(decisions));
    const save = db.prepare('INSERT INTO owner_attention_seen VALUES (?,?,?,?)');
    for (const decision of decisions) save.run(ownerId, decision.projectId, decision.publicationId, decision.digest);
  }
  advance.run(timeAfter(now, policy.interval_ms), ownerId);
  return decisions.length > 0;
}

import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { timeAfter } from './domain.js';
import type { FixtureSourceEvent, ProjectScope, SourceObservation } from './domain.js';

type Receipt =
  | { state: 'accepted'; cursor: number; projectCount: number }
  | { state: 'duplicate'; cursor: number; projectCount: number }
  | { state: 'gap'; cursor: number; replayThrough: number }
  | { state: 'conflict'; cursor: number; reason: 'event_id_conflict' | 'sequence_conflict' }
  | { state: 'denied'; reason: 'source_not_granted' | 'invalid_observation_time' };

function sourceGrants(db: DatabaseSync, ownerId: string, sourceId: string) {
  return db.prepare(`SELECT g.project_id,g.max_age_ms FROM fixture_source_grants g
    JOIN projects p ON p.owner_id=g.owner_id AND p.id=g.project_id
    WHERE g.owner_id=? AND g.source_id=? AND p.state IN ('active','paused') ORDER BY g.project_id`).all(ownerId, sourceId);
}

export function exclusiveFixtureSourceStatus(db: DatabaseSync, ownerId: string, sourceId: string, projectId: string) {
  const grants = sourceGrants(db, ownerId, sourceId);
  if (grants.length !== 1 || grants[0].project_id !== projectId) return;
  return db.prepare(`SELECT cursor,
    CASE WHEN highest_sequence>cursor THEN highest_sequence END AS replayThrough
    FROM fixture_sources WHERE owner_id=? AND id=?`).get(ownerId, sourceId);
}

export function setFixtureSourceGrant(db: DatabaseSync, scope: ProjectScope, sourceId: string, maxAgeMs: number) {
  db.prepare('INSERT INTO fixture_sources (owner_id,id) VALUES (?,?) ON CONFLICT(owner_id,id) DO NOTHING')
    .run(scope.ownerId, sourceId);
  db.prepare(`INSERT INTO fixture_source_grants (owner_id,source_id,project_id,max_age_ms,start_after)
    SELECT owner_id,id,?,?,cursor FROM fixture_sources WHERE owner_id=? AND id=?
    ON CONFLICT(owner_id,source_id,project_id) DO UPDATE SET max_age_ms=excluded.max_age_ms`)
    .run(scope.projectId, maxAgeMs, scope.ownerId, sourceId);
}

export function revokeFixtureSourceGrant(db: DatabaseSync, scope: ProjectScope, sourceId: string) {
  return db.prepare('DELETE FROM fixture_source_grants WHERE owner_id=? AND source_id=? AND project_id=?')
    .run(scope.ownerId, sourceId, scope.projectId).changes !== 0;
}

export function ingestFixtureSource(db: DatabaseSync, ownerId: string, sourceId: string, event: FixtureSourceEvent,
  now: number, observe: (scope: ProjectScope) => void, exclusiveProjectId?: string): Receipt {
  const source = db.prepare('SELECT cursor, highest_sequence FROM fixture_sources WHERE owner_id=? AND id=?')
    .get(ownerId, sourceId);
  const grants = sourceGrants(db, ownerId, sourceId);
  if (!source || !grants.length || (exclusiveProjectId !== undefined
    && (grants.length !== 1 || grants[0].project_id !== exclusiveProjectId))) return { state: 'denied', reason: 'source_not_granted' };

  const cursor = Number(source.cursor);
  const digest = createHash('sha256').update(JSON.stringify(event)).digest('hex');
  const existing = db.prepare(`SELECT digest,project_count FROM fixture_source_inbox
    WHERE owner_id=? AND source_id=? AND event_id=?`).get(ownerId, sourceId, event.eventId);
  if (existing?.digest === digest) return { state: 'duplicate', cursor, projectCount: Number(existing.project_count) };
  if (existing || event.sequence <= cursor) {
    const reason = existing ? 'event_id_conflict' : 'sequence_conflict';
    db.prepare(`INSERT INTO fixture_source_conflicts VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(owner_id,source_id,event_id,source_sequence,digest) DO NOTHING`)
      .run(ownerId, sourceId, event.eventId, event.sequence, digest, reason, now);
    return { state: 'conflict', cursor, reason };
  }
  if (event.observedAt > now) return { state: 'denied', reason: 'invalid_observation_time' };
  const highest = Math.max(Number(source.highest_sequence), event.sequence);
  if (event.sequence !== cursor + 1) {
    db.prepare('UPDATE fixture_sources SET highest_sequence=?, last_received_at=? WHERE owner_id=? AND id=?')
      .run(highest, now, ownerId, sourceId);
    return { state: 'gap', cursor, replayThrough: highest };
  }
  db.prepare('INSERT INTO fixture_source_inbox VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(ownerId, sourceId, event.eventId, event.sequence, digest, event.evidenceDigest, event.text, event.observedAt, now, grants.length);
  const insert = db.prepare(`INSERT INTO fixture_source_observations (owner_id,project_id,source_id,event_id,fresh_until)
    VALUES (?,?,?,?,?)`);
  for (const grant of grants) {
    const projectId = String(grant.project_id);
    insert.run(ownerId, projectId, sourceId, event.eventId, timeAfter(event.observedAt, Number(grant.max_age_ms)));
    observe({ ownerId, projectId });
  }
  db.prepare('UPDATE fixture_sources SET cursor=?, highest_sequence=?, last_received_at=? WHERE owner_id=? AND id=?')
    .run(event.sequence, highest, now, ownerId, sourceId);
  return { state: 'accepted', cursor: event.sequence, projectCount: grants.length };
}

export function fixtureSources(db: DatabaseSync, ownerId: string) {
  return db.prepare(`SELECT s.id, s.cursor, s.last_received_at AS lastReceivedAt,
      CASE WHEN s.highest_sequence>s.cursor THEN s.highest_sequence END AS replayThrough,
      CASE WHEN ext.source_id IS NULL THEN 'fixture' ELSE 'github_releases' END AS kind,
      ext.repository,ext.health,ext.next_poll_at AS nextPollAt,ext.last_checked_at AS lastCheckedAt,
      (SELECT count(*) FROM fixture_source_grants g WHERE g.owner_id=s.owner_id AND g.source_id=s.id) AS grantCount
    FROM fixture_sources s LEFT JOIN github_release_sources ext ON ext.owner_id=s.owner_id AND ext.source_id=s.id
    WHERE s.owner_id=? ORDER BY s.id`).all(ownerId);
}

const observationFields = `o.source_id AS sourceId, o.event_id AS eventId, i.source_sequence AS sourceSequence,
  i.evidence_digest AS evidenceDigest, i.text, i.observed_at AS observedAt, i.captured_at AS capturedAt, o.fresh_until AS freshUntil`;
const observationInbox = `FROM fixture_source_observations o
  JOIN fixture_source_inbox i ON i.owner_id=o.owner_id AND i.source_id=o.source_id AND i.event_id=o.event_id
  JOIN fixture_sources s ON s.owner_id=o.owner_id AND s.id=o.source_id`;

export function fixtureObservations(db: DatabaseSync, ownerId: string, after: number, now: number, limit: number) {
  return db.prepare(`SELECT o.sequence,o.project_id AS projectId,${observationFields},
      CASE WHEN o.fresh_until<=? OR s.highest_sequence>s.cursor OR g.project_id IS NULL OR i.source_sequence<=g.start_after
        THEN 'stale' ELSE 'fresh' END AS quality
    ${observationInbox}
    LEFT JOIN fixture_source_grants g ON g.owner_id=o.owner_id AND g.source_id=o.source_id AND g.project_id=o.project_id
    WHERE o.owner_id=? AND o.sequence>? ORDER BY o.sequence LIMIT ?`).all(now, ownerId, after, limit);
}

export function planningObservations(db: DatabaseSync, scope: ProjectScope, now: number): SourceObservation[] {
  return db.prepare(`SELECT ${observationFields} ${observationInbox}
    JOIN fixture_source_grants g ON g.owner_id=o.owner_id AND g.source_id=o.source_id AND g.project_id=o.project_id
    WHERE o.owner_id=? AND o.project_id=? AND o.fresh_until>? AND s.highest_sequence=s.cursor AND i.source_sequence>g.start_after
    ORDER BY o.sequence DESC LIMIT 20`).all(scope.ownerId, scope.projectId, now) as unknown as SourceObservation[];
}

export function planObservationsCurrent(db: DatabaseSync, scope: ProjectScope, planId: string, now: number) {
  return !db.prepare(`SELECT 1 FROM fixture_plan_observations p
    JOIN fixture_source_observations o ON o.owner_id=p.owner_id AND o.project_id=p.project_id
      AND o.source_id=p.source_id AND o.event_id=p.event_id
    JOIN fixture_source_inbox i ON i.owner_id=p.owner_id AND i.source_id=p.source_id AND i.event_id=p.event_id
    JOIN fixture_sources s ON s.owner_id=p.owner_id AND s.id=p.source_id
    LEFT JOIN fixture_source_grants g ON g.owner_id=p.owner_id AND g.source_id=p.source_id AND g.project_id=p.project_id
    WHERE p.owner_id=? AND p.project_id=? AND p.plan_id=?
      AND (o.fresh_until<=? OR s.highest_sequence>s.cursor OR g.project_id IS NULL OR i.source_sequence<=g.start_after) LIMIT 1`)
    .get(scope.ownerId, scope.projectId, planId, now);
}

import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { OwnerCommand, ProjectScope } from './domain.js';

type Design = Extract<OwnerCommand, { type: 'AuthorizeFixtureExperiment' }>['payload'];
type Reading = Extract<OwnerCommand, { type: 'RecordFixtureMetricRevision' }>['payload'];
type Experiment = { goal_id: string; goal_version: number; charter_revision: number; design_digest: string;
  ends_at: number; window_ms: number; max_publications: number; stopped_at: number | null; stop_reason: string | null; stop_evidence: string | null };

export function fixtureExperiment(db: DatabaseSync, scope: ProjectScope, id: string) {
  return db.prepare('SELECT * FROM fixture_experiments WHERE owner_id=? AND project_id=? AND id=?')
    .get(scope.ownerId, scope.projectId, id) as Experiment | undefined;
}

export function authorizeExperiment(db: DatabaseSync, scope: ProjectScope, design: Design, goalVersion: number,
  charterRevision: number, now: number) {
  const digest = createHash('sha256').update(JSON.stringify({ ...scope, design, goalVersion, charterRevision })).digest('hex');
  const inserted = db.prepare(`INSERT INTO fixture_experiments (owner_id,project_id,id,goal_id,goal_version,charter_revision,
    hypothesis,evidence_digest,design_digest,ends_at,max_publications,window_ms,stop_on_unknown,authorized_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(owner_id,project_id,id) DO NOTHING`).run(scope.ownerId, scope.projectId,
    design.experimentId, design.goalId, goalVersion, charterRevision, design.hypothesis, design.evidenceDigest, digest,
    design.endsAt, design.maxPublications, design.guardrail.windowMs, Number(design.guardrail.stopOnUnknown), now);
  return inserted.changes ? digest : undefined;
}

export function experimentAdmittedCount(db: DatabaseSync, scope: ProjectScope, experimentId: string) {
  return Number(db.prepare(`SELECT count(*) AS admitted FROM fixture_experiment_publications x
    JOIN publications p ON p.owner_id=x.owner_id AND p.project_id=x.project_id AND p.id=x.publication_id
    WHERE x.owner_id=? AND x.project_id=? AND x.experiment_id=? AND p.state IN ('authorized','publishing','unknown','published')`)
    .get(scope.ownerId, scope.projectId, experimentId)?.admitted);
}

export function experimentTriggeredByReading(db: DatabaseSync, scope: ProjectScope, reading: Reading): string | undefined {
  const result = db.prepare(`SELECT e.id FROM measurement_specs m
    JOIN fixture_experiment_publications x ON x.owner_id=m.owner_id AND x.project_id=m.project_id AND x.publication_id=m.publication_id
    JOIN fixture_experiments e ON e.owner_id=x.owner_id AND e.project_id=x.project_id AND e.id=x.experiment_id
    JOIN publication_receipts r ON r.owner_id=m.owner_id AND r.project_id=m.project_id AND r.publication_id=m.publication_id
    WHERE m.owner_id=? AND m.project_id=? AND m.commitment_id=? AND m.window_end=r.published_at+e.window_ms
      AND e.stopped_at IS NULL AND ((?='known' AND ?=0) OR (?='unknown' AND e.stop_on_unknown=1))`)
    .get(scope.ownerId, scope.projectId, reading.commitmentId, reading.reading.quality,
      reading.reading.quality === 'known' ? reading.reading.value : null, reading.reading.quality);
  return result ? String(result.id) : undefined;
}

export function expiredGuardrailReadings(db: DatabaseSync, now: number) {
  return db.prepare(`SELECT e.owner_id AS ownerId,e.project_id AS projectId,e.id AS experimentId,
      m.commitment_id AS commitmentId,m.publication_id AS publicationId,m.retry_deadline AS retryDeadline
    FROM fixture_experiments e JOIN fixture_experiment_publications x
      ON x.owner_id=e.owner_id AND x.project_id=e.project_id AND x.experiment_id=e.id
    JOIN measurement_specs m ON m.owner_id=x.owner_id AND m.project_id=x.project_id AND m.publication_id=x.publication_id
    JOIN publication_receipts r ON r.owner_id=m.owner_id AND r.project_id=m.project_id AND r.publication_id=m.publication_id
    WHERE e.stopped_at IS NULL AND e.stop_on_unknown=1 AND m.window_end=r.published_at+e.window_ms AND m.retry_deadline<?
      AND NOT EXISTS (SELECT 1 FROM fixture_metric_revisions recorded WHERE recorded.owner_id=m.owner_id
        AND recorded.project_id=m.project_id AND recorded.commitment_id=m.commitment_id)
    ORDER BY m.retry_deadline,e.owner_id,e.project_id,e.id,m.commitment_id`).all(now) as unknown as
    (ProjectScope & { experimentId: string; commitmentId: string; publicationId: string; retryDeadline: number })[];
}

export function projectExperiments(db: DatabaseSync, scope: ProjectScope) {
  return db.prepare(`SELECT e.id,e.goal_id AS goalId,e.goal_version AS goalVersion,e.hypothesis,e.design_digest AS designDigest,
      e.evidence_digest AS evidenceDigest,e.ends_at AS endsAt,e.max_publications AS maxPublications,
      e.window_ms AS guardrailWindowMs,e.stop_on_unknown AS stopOnUnknown,e.stopped_at AS stoppedAt,e.stop_reason AS stopReason,
      e.stop_evidence AS stopEvidence,CASE WHEN e.stopped_at IS NULL THEN 'active' ELSE 'stopped' END AS state,
      (SELECT max(a.revision) FROM fixture_experiment_assessments a WHERE a.owner_id=e.owner_id AND a.project_id=e.project_id
        AND a.experiment_id=e.id) AS latestAssessmentRevision,
      (SELECT count(*) FROM fixture_experiment_publications x JOIN publications p
        ON p.owner_id=x.owner_id AND p.project_id=x.project_id AND p.id=x.publication_id
        WHERE x.owner_id=e.owner_id AND x.project_id=e.project_id AND x.experiment_id=e.id
          AND p.state IN ('publishing','unknown')) AS awaitingReceipts
    FROM fixture_experiments e WHERE e.owner_id=? AND e.project_id=? ORDER BY e.authorized_at,e.id`)
    .all(scope.ownerId, scope.projectId).map(row => ({ ...row, stopOnUnknown: row.stopOnUnknown === 1,
      stopEvidence: row.stopEvidence === null ? null : JSON.parse(String(row.stopEvidence)) }));
}

export function assessExperiment(db: DatabaseSync, scope: ProjectScope, experimentId: string, expectedRevision: number, now: number) {
  const { ownerId, projectId } = scope;
  const experiment = fixtureExperiment(db, scope, experimentId);
  if (!experiment || experiment.stopped_at === null) return { reason: 'experiment_not_assessable' } as const;
  const previous = db.prepare(`SELECT revision,digest FROM fixture_experiment_assessments WHERE owner_id=? AND project_id=?
    AND experiment_id=? ORDER BY revision DESC LIMIT 1`).get(ownerId, projectId, experimentId);
  if (expectedRevision !== Number(previous?.revision ?? 0)) return { reason: 'experiment_assessment_revision_conflict' } as const;
  const evidence = db.prepare(`SELECT p.id AS publicationId,p.channel_id AS channelId,r.external_id AS externalId,m.commitment_id AS commitmentId,
      m.window_end AS windowEnd,result.source_revision AS observationRevision,result.evidence_digest AS evidenceDigest,
      result.value,closed.disposition AS commitmentDisposition,
      CASE WHEN p.state IN ('publishing','unknown') THEN 'awaiting_receipt'
        WHEN result.quality IS NOT NULL THEN result.quality WHEN closed.disposition IS NOT NULL THEN 'measurement_closed'
        WHEN m.window_end>? THEN 'not_mature' WHEN m.retry_deadline>=? THEN 'awaiting_measurement' ELSE 'not_available' END AS quality
    FROM fixture_experiment_publications x JOIN publications p ON p.owner_id=x.owner_id AND p.project_id=x.project_id AND p.id=x.publication_id
    LEFT JOIN publication_receipts r ON r.owner_id=p.owner_id AND r.project_id=p.project_id AND r.publication_id=p.id
    LEFT JOIN measurement_specs m ON m.owner_id=p.owner_id AND m.project_id=p.project_id AND m.publication_id=p.id
      AND m.metric_version='fixture.receipts.v1' AND m.window_end=r.published_at+?
    LEFT JOIN commitment_dispositions closed ON closed.owner_id=m.owner_id AND closed.project_id=m.project_id AND closed.commitment_id=m.commitment_id
    LEFT JOIN fixture_metric_revisions result ON result.owner_id=m.owner_id AND result.project_id=m.project_id AND result.commitment_id=m.commitment_id
      AND result.source_revision=(SELECT max(source_revision) FROM fixture_metric_revisions
        WHERE owner_id=m.owner_id AND project_id=m.project_id AND commitment_id=m.commitment_id)
    WHERE x.owner_id=? AND x.project_id=? AND x.experiment_id=? AND p.state IN ('publishing','unknown','published') ORDER BY p.id`)
    .all(now, now, experiment.window_ms, ownerId, projectId, experimentId).map(item => ({ ...item }));
  const expenses = db.prepare(`SELECT r.state,r.amount,r.used FROM fixture_experiment_publications x
    JOIN publications p ON p.owner_id=x.owner_id AND p.project_id=x.project_id AND p.id=x.publication_id
    JOIN dispatches d ON d.owner_id=p.owner_id AND d.project_id=p.project_id AND (d.task_id=p.task_id OR d.task_id IN (
      SELECT task_id FROM measurement_specs WHERE owner_id=p.owner_id AND project_id=p.project_id AND publication_id=p.id))
    JOIN reservations r ON r.dispatch_id=d.id WHERE x.owner_id=? AND x.project_id=? AND x.experiment_id=?`);
  expenses.setReadBigInts(true);
  let settled = 0n, reserved = 0n, unknown = 0n;
  for (const row of expenses.all(ownerId, projectId, experimentId)) {
    if (row.state === 'settled' && row.used !== null) settled += row.used as bigint;
    else if (row.state === 'held') reserved += row.amount as bigint;
    else if (row.state === 'pending_reconciliation' || row.state === 'settled') unknown += row.amount as bigint;
  }
  const known = evidence.filter(item => item.quality === 'known');
  const assessment = {
    conclusion: 'inconclusive', attribution: 'observational', reason: 'no_comparable_control', designDigest: experiment.design_digest,
    metricVersion: 'fixture.receipts.v1', windowMs: experiment.window_ms, stoppedAt: experiment.stopped_at, stopReason: experiment.stop_reason,
    stopEvidence: experiment.stop_evidence === null ? null : JSON.parse(experiment.stop_evidence),
    counts: { observed: known.length, zero: known.filter(item => item.value === 0).length,
      positive: known.filter(item => item.value === 1).length, unresolved: evidence.length - known.length },
    cost: { settledUnits: String(settled), reservedUnits: String(reserved), unknownUnits: String(unknown) }, evidence,
  };
  const snapshot = JSON.stringify(assessment);
  const digest = createHash('sha256').update(snapshot).digest('hex');
  if (previous?.digest === digest) return { unchanged: true } as const;
  const revision = expectedRevision + 1;
  db.prepare(`INSERT INTO fixture_experiment_assessments (owner_id,project_id,experiment_id,revision,digest,recorded_at,assessment)
    VALUES (?,?,?,?,?,?,?)`).run(ownerId, projectId, experimentId, revision, digest, now, snapshot);
  return { revision, digest } as const;
}

export function experimentAssessments(db: DatabaseSync, ownerId: string, after: number, limit: number) {
  return db.prepare(`SELECT sequence,project_id AS projectId,experiment_id AS experimentId,revision,digest,recorded_at AS recordedAt,assessment
    FROM fixture_experiment_assessments WHERE owner_id=? AND sequence>? ORDER BY sequence LIMIT ?`).all(ownerId, after, limit)
    .map(row => ({ ...row, assessment: JSON.parse(String(row.assessment)) }));
}

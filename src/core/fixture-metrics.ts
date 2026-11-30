import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { MetricReceipt, OwnerCommand, ProjectScope } from './domain.js';

type RevisionCommand = Extract<OwnerCommand, { type: 'RecordFixtureMetricRevision' }>['payload'];
type RevisionResult =
  | { state: 'recorded'; reportId: string; supersedesReportId: string }
  | { state: 'duplicate' }
  | { state: 'denied'; reason: string };

function appendReport(db: DatabaseSync, scope: ProjectScope, commitmentId: string, revision: number, now: number,
  previous: string | null) {
  const reportId = randomUUID();
  db.prepare(`INSERT INTO fixture_measurement_reports
    (owner_id,project_id,id,commitment_id,source_revision,supersedes_report_id,created_at) VALUES (?,?,?,?,?,?,?)`)
    .run(scope.ownerId, scope.projectId, reportId, commitmentId, revision, previous, now);
  return reportId;
}

export function recordMeasuredFixture(db: DatabaseSync, scope: ProjectScope, commitmentId: string, evaluationId: string,
  metric: MetricReceipt, evidenceDigest: string | null, now: number) {
  db.prepare(`INSERT INTO fixture_metric_revisions
    (owner_id,project_id,commitment_id,source_revision,quality,value,observed_at,recorded_at,evidence_digest,evaluation_id)
    VALUES (?,?,?,1,'known',?,?,?,?,?)`).run(scope.ownerId, scope.projectId, commitmentId, metric.value,
    metric.observedAt, now, evidenceDigest, evaluationId);
  return appendReport(db, scope, commitmentId, 1, now, null);
}

export function reviseMeasuredFixture(db: DatabaseSync, scope: ProjectScope, data: RevisionCommand, now: number): RevisionResult {
  const { ownerId, projectId } = scope;
  const subject = db.prepare(`SELECT 1 FROM measurement_specs m
    JOIN publication_receipts p ON p.owner_id=m.owner_id AND p.project_id=m.project_id AND p.publication_id=m.publication_id
    WHERE m.owner_id=? AND m.project_id=? AND m.commitment_id=? AND m.publication_id=? AND p.external_id=?
      AND m.metric_version=? AND m.window_end=?`).get(ownerId, projectId, data.commitmentId, data.publicationId,
    data.externalId, data.metricVersion, data.windowEnd);
  if (!subject) return { state: 'denied', reason: 'metric_subject_mismatch' };
  if (data.observedAt < data.windowEnd || data.observedAt > now) {
    return { state: 'denied', reason: 'invalid_metric_observation_time' };
  }
  const digest = createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const prior = db.prepare(`SELECT receipt_digest FROM fixture_metric_revisions
    WHERE owner_id=? AND project_id=? AND commitment_id=? AND source_revision=?`)
    .get(ownerId, projectId, data.commitmentId, data.sourceRevision);
  if (prior) {
    return prior.receipt_digest === digest ? { state: 'duplicate' } : { state: 'denied', reason: 'metric_revision_conflict' };
  }
  const latest = db.prepare(`SELECT r.source_revision, report.id AS report_id FROM fixture_metric_revisions r
    JOIN fixture_measurement_reports report ON report.owner_id=r.owner_id AND report.project_id=r.project_id
      AND report.commitment_id=r.commitment_id AND report.source_revision=r.source_revision
    WHERE r.owner_id=? AND r.project_id=? AND r.commitment_id=? ORDER BY r.source_revision DESC LIMIT 1`)
    .get(ownerId, projectId, data.commitmentId);
  if (!latest) return { state: 'denied', reason: 'metric_not_yet_verified' };
  if (data.sourceRevision <= Number(latest.source_revision)) return { state: 'denied', reason: 'metric_revision_stale' };
  if (data.supersedesRevision !== latest.source_revision) {
    return { state: 'denied', reason: 'metric_supersession_conflict' };
  }
  const reading = data.reading;
  db.prepare(`INSERT INTO fixture_metric_revisions
    (owner_id,project_id,commitment_id,source_revision,supersedes_revision,quality,value,unknown_reason,
      observed_at,recorded_at,evidence_digest,receipt_digest) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(ownerId, projectId, data.commitmentId, data.sourceRevision, data.supersedesRevision, reading.quality,
      reading.quality === 'known' ? reading.value : null, reading.quality === 'unknown' ? reading.reason : null,
      data.observedAt, now, data.evidenceDigest, digest);
  const supersedesReportId = String(latest.report_id);
  const reportId = appendReport(db, scope, data.commitmentId, data.sourceRevision, now, supersedesReportId);
  return { state: 'recorded', reportId, supersedesReportId };
}

export function fixtureMeasurementReports(db: DatabaseSync, ownerId: string, after: number, limit: number) {
  return db.prepare(`SELECT report.rowid AS sequence, report.id, report.project_id AS projectId, report.commitment_id AS commitmentId,
      report.supersedes_report_id AS supersedesReportId, report.created_at AS createdAt,
      m.publication_id AS publicationId, m.metric_version AS metricVersion, m.window_end AS windowEnd,
      r.source_revision AS sourceRevision, r.supersedes_revision AS supersedesRevision, r.quality, r.value,
      CASE WHEN r.source_revision=1 THEN 'independent_fixture_verification' ELSE 'owner_fixture_revision' END AS source,
      r.unknown_reason AS unknownReason, r.observed_at AS observedAt, r.evidence_digest AS evidenceDigest,
      p.channel_id AS channelId, p.external_id AS externalId
    FROM fixture_measurement_reports report
    JOIN fixture_metric_revisions r ON r.owner_id=report.owner_id AND r.project_id=report.project_id
      AND r.commitment_id=report.commitment_id AND r.source_revision=report.source_revision
    JOIN measurement_specs m ON m.owner_id=report.owner_id AND m.project_id=report.project_id AND m.commitment_id=report.commitment_id
    JOIN publication_receipts p ON p.owner_id=m.owner_id AND p.project_id=m.project_id AND p.publication_id=m.publication_id
    WHERE report.owner_id=? AND report.rowid>? ORDER BY report.rowid LIMIT ?`).all(ownerId, after, limit);
}

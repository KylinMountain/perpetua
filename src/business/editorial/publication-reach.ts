import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { OwnerCommand, ProjectScope } from '../../core/domain.js';

type Reading = Extract<OwnerCommand, { type: 'RecordPublicationEngagement' }>['payload'];
type Request = Extract<OwnerCommand, { type: 'DiagnosePublicationReach' }>['payload'];
type Window = { commitmentId: string; publicationId: string; channelId: string; externalId: string; publishedAt: number; windowEnd: number;
  cohortId: string | null; revision: number | null; evidenceDigest: string | null; receiptDigest: string | null; observedAt: number | null;
  reads: number | null; impressions: number | null; clicks: number | null };
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

function measurementWindow(db: DatabaseSync, { ownerId, projectId }: ProjectScope, commitmentId: string) {
  return db.prepare(`SELECT m.commitment_id AS commitmentId,p.publication_id AS publicationId,p.channel_id AS channelId,
      p.external_id AS externalId,p.published_at AS publishedAt,m.window_end AS windowEnd,
      r.cohort_id AS cohortId,r.revision,r.evidence_digest AS evidenceDigest,r.receipt_digest AS receiptDigest,
      r.observed_at AS observedAt,r.reads,r.impressions,r.clicks
    FROM measurement_specs m JOIN publication_receipts p ON p.owner_id=m.owner_id AND p.project_id=m.project_id AND p.publication_id=m.publication_id
    LEFT JOIN publication_engagement r ON r.owner_id=m.owner_id AND r.project_id=m.project_id AND r.commitment_id=m.commitment_id
      AND r.revision=(SELECT max(revision) FROM publication_engagement WHERE owner_id=m.owner_id AND project_id=m.project_id
        AND commitment_id=m.commitment_id)
    WHERE m.owner_id=? AND m.project_id=? AND m.commitment_id=?`).get(ownerId, projectId, commitmentId) as Window | undefined;
}

export function recordPublicationEngagement(db: DatabaseSync, scope: ProjectScope, reading: Reading, now: number) {
  const window = measurementWindow(db, scope, reading.commitmentId);
  if (!window || window.externalId !== reading.externalId) return { reason: 'engagement_subject_mismatch' } as const;
  if (reading.observedAt < window.windowEnd || reading.observedAt > now) return { reason: 'engagement_time_invalid' } as const;
  if (reading.clicks !== null && reading.impressions !== null && reading.clicks > reading.impressions) {
    return { reason: 'engagement_clicks_exceed_impressions' } as const;
  }
  const receiptDigest = digest(JSON.stringify(reading));
  if (window.revision === reading.revision && window.receiptDigest === receiptDigest) return { unchanged: true } as const;
  if (reading.revision !== (window.revision ?? 0) + 1) return { reason: 'engagement_revision_conflict' } as const;
  if (window.cohortId !== null && window.cohortId !== reading.cohortId) return { reason: 'engagement_cohort_conflict' } as const;
  db.prepare(`INSERT INTO publication_engagement VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(scope.ownerId, scope.projectId,
    reading.commitmentId, reading.revision, reading.cohortId, reading.observedAt, reading.evidenceDigest, receiptDigest,
    reading.reads, reading.impressions, reading.clicks);
  return { revision: reading.revision } as const;
}

export function twiceMedian(values: (number | null)[]) {
  const known = values.flatMap(value => value === null ? [] : [value]).sort((a, b) => a - b);
  if (known.length < 2) return null;
  return BigInt(known[Math.floor((known.length - 1) / 2)]) + BigInt(known[Math.floor(known.length / 2)]);
}

export function decimalHalf(value: bigint): string {
  const absolute = value < 0n ? -value : value;
  return (value < 0n ? '-' : '') + String(absolute / 2n) + (absolute % 2n === 0n ? '' : '.5');
}

function evidence(window: Window) {
  const { receiptDigest, ...fields } = window;
  return fields;
}

export function diagnosePublicationReach(db: DatabaseSync, scope: ProjectScope, request: Request, now: number) {
  const { ownerId, projectId } = scope;
  const target = measurementWindow(db, scope, request.commitmentId);
  if (!target || target.windowEnd > now) return { reason: 'reach_target_unavailable' } as const;
  const previous = db.prepare(`SELECT revision,digest FROM publication_reach_reports WHERE owner_id=? AND project_id=? AND commitment_id=?
    ORDER BY revision DESC LIMIT 1`).get(ownerId, projectId, request.commitmentId);
  if (request.expectedRevision !== Number(previous?.revision ?? 0)) return { reason: 'reach_report_revision_conflict' } as const;
  const baseline = [];
  const publicationIds = new Set([target.publicationId]);
  const windowMs = target.windowEnd - target.publishedAt;
  for (const id of [...request.baselineCommitmentIds].sort()) {
    const sample = measurementWindow(db, scope, id);
    if (!sample || sample.channelId !== target.channelId || sample.publishedAt >= target.publishedAt || sample.windowEnd > now
      || sample.windowEnd - sample.publishedAt !== windowMs || publicationIds.has(sample.publicationId)
      || (sample.cohortId !== null && target.cohortId !== null && sample.cohortId !== target.cohortId)) {
      return { reason: 'reach_baseline_not_comparable' } as const;
    }
    publicationIds.add(sample.publicationId);
    baseline.push(sample);
  }
  const comparable = target.cohortId === null ? [] : baseline.filter(sample => sample.cohortId === target.cohortId);
  const medianReads = twiceMedian(comparable.map(sample => sample.reads));
  const delta = medianReads === null || target.reads === null ? null : BigInt(target.reads) * 2n - medianReads;
  const state = delta === null ? 'insufficient_evidence' : delta < 0n ? 'below_baseline' : 'at_or_above_baseline';
  const gaps = [];
  if (target.cohortId === null) gaps.push('target_cohort_unknown');
  if (target.reads === null) gaps.push('target_reads_unknown');
  if (medianReads === null) gaps.push('insufficient_known_baseline_reads');
  if (comparable.length < baseline.length) gaps.push('baseline_cohort_unknown');
  const hypotheses = [];
  const nextExperiments = [];
  if (state === 'below_baseline') {
    const medianImpressions = twiceMedian(comparable.map(sample => sample.impressions));
    if (medianImpressions === null || target.impressions === null) gaps.push('insufficient_impressions');
    else if (BigInt(target.impressions) * 2n < medianImpressions) {
      hypotheses.push('lower_exposure');
      nextExperiments.push({ variable: 'distribution_time', primaryMetric: 'reads', companionMetric: 'impressions' });
    }
    const paired = comparable.filter(sample => sample.clicks !== null && sample.impressions !== null && sample.impressions > 0);
    if (paired.length < 2 || target.clicks === null || target.impressions === null || target.impressions === 0) {
      gaps.push('insufficient_click_through_data');
    } else {
      const counts = paired.reduce((sum, sample) => ({ clicks: sum.clicks + BigInt(sample.clicks!),
        impressions: sum.impressions + BigInt(sample.impressions!) }), { clicks: 0n, impressions: 0n });
      if (BigInt(target.clicks) * counts.impressions < counts.clicks * BigInt(target.impressions)) {
        hypotheses.push('lower_click_through');
        nextExperiments.push({ variable: 'headline', primaryMetric: 'reads', companionMetric: 'click_through' });
      }
    }
  }
  if (state === 'below_baseline' && !hypotheses.length) gaps.push('cause_unresolved');
  const report = { method: 'observational.v1', state, windowMs, medianReads: medianReads === null ? null : decimalHalf(medianReads),
    differenceReads: delta === null ? null : decimalHalf(delta), baselineReadings: comparable.filter(sample => sample.reads !== null).length,
    gaps, hypotheses, nextExperiments, target: evidence(target), baseline: baseline.map(evidence) };
  const snapshot = JSON.stringify(report);
  const reportDigest = digest(snapshot);
  if (previous?.digest === reportDigest) return { unchanged: true } as const;
  const revision = request.expectedRevision + 1;
  db.prepare(`INSERT INTO publication_reach_reports(owner_id,project_id,commitment_id,revision,digest,recorded_at,report)
    VALUES (?,?,?,?,?,?,?)`).run(ownerId, projectId, request.commitmentId, revision, reportDigest, now, snapshot);
  return { revision, digest: reportDigest } as const;
}

export function publicationReachReports(db: DatabaseSync, ownerId: string, after: number, limit: number, recent = false) {
  const rows = db.prepare(`SELECT sequence,project_id AS projectId,commitment_id AS commitmentId,revision,digest,recorded_at AS recordedAt,report
    FROM publication_reach_reports WHERE owner_id=? AND sequence>? ORDER BY sequence ${recent ? 'DESC' : 'ASC'} LIMIT ?`).all(ownerId, after, limit);
  return (recent ? rows.reverse() : rows).map(row => ({ ...row, report: JSON.parse(String(row.report)) }));
}

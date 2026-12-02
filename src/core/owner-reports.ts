import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { fixturePublicationUnits, timeAfter } from './domain.js';
import type { ProjectScope } from './domain.js';
import { budgetExposure } from './resource-budget.js';
import { projectFinance } from './finance.js';
import { projectExperiments } from './fixture-experiments.js';
import { projectDeployments } from './local-deployments.js';
import { projectWorkRequests } from './work-requests.js';
import { pendingSupportReviews } from './customer-feedback.js';

export function scheduleProjectBrief(db: DatabaseSync, scope: ProjectScope, intervalMs: number, now: number) {
  db.prepare(`INSERT INTO project_brief_schedule (owner_id,project_id,interval_ms,next_at) VALUES (?,?,?,?)
    ON CONFLICT(owner_id,project_id) DO UPDATE SET interval_ms=excluded.interval_ms,next_at=excluded.next_at
    WHERE project_brief_schedule.interval_ms<>excluded.interval_ms`)
    .run(scope.ownerId, scope.projectId, intervalMs, timeAfter(now, intervalMs));
}

export function pendingOwnerDecisions(db: DatabaseSync, ownerId: string, now: number, projectId: string | null = null, publicationId: string | null = null) {
  return db.prepare(`SELECT p.project_id AS projectId,p.id AS publicationId,p.channel_id AS channelId,
      p.revision_id AS revisionId,p.digest,p.expires_at AS expiresAt,? AS estimatedUnits,'awaiting_owner' AS state
    FROM publications p JOIN projects project ON project.owner_id=p.owner_id AND project.id=p.project_id
    JOIN goals g ON g.owner_id=p.owner_id AND g.project_id=p.project_id AND g.id=p.goal_id AND g.version=p.goal_version
    JOIN responsibilities r ON r.owner_id=p.owner_id AND r.project_id=p.project_id AND r.charter_revision=p.charter_revision
    WHERE p.owner_id=? AND (? IS NULL OR p.project_id=?) AND (? IS NULL OR p.id=?) AND project.state='active' AND p.state='proposed' AND p.expires_at>?
      AND NOT EXISTS (SELECT 1 FROM goal_achievements a WHERE a.owner_id=g.owner_id AND a.project_id=g.project_id
        AND a.goal_id=g.id AND a.goal_version=g.version)
    ORDER BY p.expires_at,p.project_id,p.id`).all(fixturePublicationUnits, ownerId, projectId, projectId, publicationId, publicationId, now);
}

export function ownerRiskSnapshot(db: DatabaseSync, ownerId: string, now: number, projectId: string | null = null) {
  const unknownDispatches = db.prepare(`SELECT d.project_id AS projectId,d.id AS dispatchId,d.task_id AS taskId,
      p.state AS placementState,r.amount AS reservedUnits,r.state AS reservationState
    FROM dispatches d
    LEFT JOIN local_placements p ON p.dispatch_id=d.id
    LEFT JOIN reservations r ON r.dispatch_id=d.id
    WHERE d.owner_id=? AND (? IS NULL OR d.project_id=?) AND d.state='unknown'
    ORDER BY d.project_id,d.id`).all(ownerId, projectId, projectId);
  const unknownPublications = db.prepare(`SELECT p.project_id AS projectId,p.id AS publicationId,p.channel_id AS channelId,
      q.due_at AS nextReconciliationAt,q.last_reason AS reconciliationReason
    FROM publications p
    LEFT JOIN fixture_publication_reconciliation q ON q.dispatch_id=(
      SELECT d.id FROM dispatches d WHERE d.task_id=p.task_id ORDER BY d.attempt DESC LIMIT 1
    ) WHERE p.owner_id=? AND (? IS NULL OR p.project_id=?) AND p.state='unknown' ORDER BY p.project_id,p.id`)
    .all(ownerId, projectId, projectId);
  const overdueCommitments = db.prepare(`SELECT project_id AS projectId,id AS commitmentId,goal_id AS goalId,due_at AS dueAt
    FROM open_commitments WHERE owner_id=? AND (? IS NULL OR project_id=?) AND due_at<=?
    ORDER BY due_at,project_id,id`).all(ownerId, projectId, projectId, now);
  return { unknownDispatches, unknownPublications, overdueCommitments };
}

function budgetSummary(db: DatabaseSync, scope: ProjectScope) {
  const { ownerId, projectId } = scope;
  const limit = db.prepare('SELECT limit_units AS limitUnits FROM budget_accounts WHERE owner_id=? AND project_id=?')
    .get(ownerId, projectId)?.limitUnits;
  const { settledUnits, heldUnits, unknownUnits } = budgetExposure(db, ownerId, projectId);
  return { limitUnits: limit ?? null, settledUnits, heldUnits, unknownUnits };
}

export function produceProjectBrief(db: DatabaseSync, now: number) {
  const row = db.prepare(`SELECT s.owner_id AS ownerId,s.project_id AS projectId,s.next_at AS earliest,
      s.interval_ms AS intervalMs,s.last_event_sequence AS after,p.title,p.state
    FROM project_brief_schedule s JOIN projects p ON p.owner_id=s.owner_id AND p.id=s.project_id
    WHERE p.state IN ('active','paused') AND NOT EXISTS (SELECT 1 FROM project_department x
      WHERE x.owner_id=p.owner_id AND x.project_id=p.id AND x.stopped_at IS NOT NULL) AND s.next_at<=? AND s.next_at<9007199254740991
    ORDER BY s.next_at,s.owner_id,s.project_id LIMIT 1`).get(now) as
    (ProjectScope & { earliest: number; intervalMs: number; after: number; title: string; state: string }) | undefined;
  if (!row) return;
  const { ownerId, projectId } = row;
  const skippedWindows = Math.floor((now - row.earliest) / row.intervalMs);
  const scheduledAt = row.earliest + skippedWindows * row.intervalMs;
  const through = Number(db.prepare(`SELECT coalesce(max(sequence),0) AS through FROM outbox
    WHERE owner_id=? AND project_id=?`).get(ownerId, projectId)?.through);
  const acceptedEvents = `FROM outbox event JOIN evaluations e ON e.owner_id=event.owner_id AND e.project_id=event.project_id
      AND e.id=json_extract(event.payload,'$.evaluationId') AND e.verdict='accepted'`;
  const within = `WHERE event.owner_id=? AND event.project_id=? AND event.type='evaluation.recorded'
    AND event.sequence>? AND event.sequence<=? ORDER BY event.sequence`;
  const verifiedOutputs = db.prepare(`SELECT e.id AS evaluationId,e.task_id AS taskId,e.dispatch_id AS dispatchId,
      e.artifact_ref AS artifactRef,e.evidence_hash AS evidenceHash,e.recorded_at AS recordedAt
    ${acceptedEvents} ${within}`).all(ownerId, projectId, row.after, through);
  const outcomes = db.prepare(`SELECT o.id,o.goal_id AS goalId,o.evaluation_id AS evaluationId,o.contribution,o.recorded_at AS recordedAt
    ${acceptedEvents} JOIN outcomes o ON o.owner_id=e.owner_id AND o.project_id=e.project_id AND o.evaluation_id=e.id ${within}`)
    .all(ownerId, projectId, row.after, through);
  const fulfilledCommitments = db.prepare(`SELECT c.id AS commitmentId,c.goal_id AS goalId,c.due_at AS dueAt,
      e.id AS evaluationId,e.recorded_at AS fulfilledAt ${acceptedEvents}
    JOIN commitments c ON c.owner_id=e.owner_id AND c.project_id=e.project_id AND c.evaluation_id=e.id ${within}`)
    .all(ownerId, projectId, row.after, through);
  const pendingCommitments = db.prepare(`SELECT id AS commitmentId,goal_id AS goalId,due_at AS dueAt
    FROM open_commitments WHERE owner_id=? AND project_id=? AND due_at>? ORDER BY due_at,id`)
    .all(ownerId, projectId, now);
  const closedCommitments = db.prepare(`SELECT c.id AS commitmentId,c.goal_id AS goalId,c.due_at AS dueAt,
      d.disposition AS state,d.reason,d.decided_at AS decidedAt
    FROM outbox event JOIN commitment_dispositions d ON d.owner_id=event.owner_id AND d.project_id=event.project_id
      AND d.commitment_id=event.correlation_id
    JOIN commitments c ON c.owner_id=d.owner_id AND c.project_id=d.project_id AND c.id=d.commitment_id
    WHERE event.owner_id=? AND event.project_id=? AND event.type='commitment.decided'
      AND event.sequence>? AND event.sequence<=? ORDER BY event.sequence`).all(ownerId, projectId, row.after, through);
  const measurementUpdates = db.prepare(`SELECT b.id AS reportId,b.commitment_id AS commitmentId,
      b.source_revision AS sourceRevision,b.supersedes_report_id AS supersedesReportId,r.quality,r.value
    FROM outbox event JOIN fixture_measurement_reports b ON b.owner_id=event.owner_id AND b.project_id=event.project_id
      AND b.id=json_extract(event.payload,'$.reportId')
    JOIN fixture_metric_revisions r ON r.owner_id=b.owner_id AND r.project_id=b.project_id
      AND r.commitment_id=b.commitment_id AND r.source_revision=b.source_revision
    WHERE event.owner_id=? AND event.project_id=? AND event.type IN ('measurement.recorded','measurement.report_corrected')
      AND event.sequence>? AND event.sequence<=? ORDER BY event.sequence`).all(ownerId, projectId, row.after, through);
  const nextWake = db.prepare('SELECT due_at AS dueAt,reasons FROM wakeups WHERE owner_id=? AND project_id=? AND pending=1')
    .get(ownerId, projectId);
  const snapshot = {
    title: row.title, state: row.state, verifiedOutputs, outcomes, fulfilledCommitments, pendingCommitments, closedCommitments, measurementUpdates,
    pendingDecisions: pendingOwnerDecisions(db, ownerId, now, projectId),
    pendingSupportReviews: pendingSupportReviews(db, ownerId, projectId),
    risks: ownerRiskSnapshot(db, ownerId, now, projectId),
    budget: budgetSummary(db, row),
    finance: projectFinance(db, row),
    experiments: projectExperiments(db, row),
    ...projectDeployments(db, row),
    workRequests: projectWorkRequests(db, row, now),
    nextWake: nextWake ? { dueAt: nextWake.dueAt, reasons: JSON.parse(String(nextWake.reasons)) } : null,
  };
  const briefId = randomUUID();
  db.prepare(`INSERT INTO project_briefs (id,owner_id,project_id,scheduled_at,captured_at,from_event_sequence,
    through_event_sequence,skipped_windows,snapshot) VALUES (?,?,?,?,?,?,?,?,?)`).run(
    briefId, ownerId, projectId, scheduledAt, now, row.after, through, skippedWindows, JSON.stringify(snapshot),
  );
  db.prepare(`UPDATE project_brief_schedule SET next_at=?,last_event_sequence=? WHERE owner_id=? AND project_id=?`)
    .run(timeAfter(scheduledAt, row.intervalMs), through, ownerId, projectId);
  return { ownerId, projectId, briefId, scheduledAt };
}

export function projectBriefs(db: DatabaseSync, ownerId: string, after: number, limit: number, projectId?: string, recent = false) {
  const rows = db.prepare(`SELECT sequence,id,project_id AS projectId,scheduled_at AS scheduledAt,captured_at AS capturedAt,
    from_event_sequence AS fromEventSequence,through_event_sequence AS throughEventSequence,skipped_windows AS skippedWindows,snapshot
    FROM project_briefs WHERE owner_id=? AND sequence>? AND (? IS NULL OR project_id=?) ORDER BY sequence ${recent ? 'DESC' : 'ASC'} LIMIT ?`)
    .all(ownerId, after, projectId ?? null, projectId ?? null, limit);
  return (recent ? rows.reverse() : rows).map(row => ({ ...row, snapshot: JSON.parse(String(row.snapshot)) }));
}

export function latestProjectBriefs(db: DatabaseSync, ownerId: string) {
  return db.prepare(`SELECT b.id,b.sequence,b.project_id AS projectId,b.scheduled_at AS scheduledAt,b.captured_at AS capturedAt
    FROM projects p JOIN project_briefs b ON b.sequence=(
      SELECT recent.sequence FROM project_briefs recent WHERE recent.owner_id=p.owner_id AND recent.project_id=p.id
      ORDER BY recent.sequence DESC LIMIT 1
    ) WHERE p.owner_id=? ORDER BY b.sequence DESC`).all(ownerId);
}

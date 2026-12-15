import { beginExecution, executionAttempt, recordExecution, revokeExecution } from './execution-protocol.js';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { departmentReportSchema, dshTextAction, fixtureAction, fixturePublicationUnits, fixtureSourceEventSchema, id, isModelText, localDeploymentRunbook, localHealthDeploymentRunbook, ownerCommandSchema,
  ownerMessageConfirmationSchema, ownerMessageSchema, planningLeaseMs, planningResultSchema, systemClock, timeAfter, wechatReadRequestSchema } from './domain.js';
import type {
  Clock, Decision, Execution, ExecutionResult, FixtureTaskKind, Goal, MeasurementRequest, MeasurementWindow, OwnerCommand, Plan, PlanningInput,
  Project, ProjectScope, PublicationReceipt, PublicationReconciliation, TaskCriterion, VerificationInput, VerificationResult,
} from './domain.js';
import { currentOperationsSummary, isEmptySnapshot, productOperationsFact, productOperationsMaxAge, productOperationsSnapshot,
  sameOperationsSignal, summarizeProductOperations } from './product-operations-snapshot.js';
import type { DepartmentReport } from './domain.js';
import type { Storage } from './storage.js';
import { departmentReports, produceSecretaryBriefs, projectDepartment, projectDirectives, recordDepartmentReport,
  ownerTitle, recordDirective, secretaryFeed, setOwnerTitle, topicRounds, validateDirective } from './secretary.js';
import { fixtureMeasurementReports, recordMeasuredFixture, reviseMeasuredFixture } from './fixture-metrics.js';
import { assessExperiment, authorizeExperiment, experimentAdmittedCount, experimentAssessments, experimentTriggeredByReading, expiredGuardrailReadings, fixtureExperiment,
  projectExperiments } from './fixture-experiments.js';
import { configureOwnerAttention, ownerAttentionDigests, produceOwnerAttention } from './owner-attention.js';
import { planningMemories, planMemoryRefsCurrent, projectMemoryHistory, recordProjectMemory, withdrawProjectMemory } from './project-memory.js';
import { recordExperienceCandidate, reviewExperienceCandidate } from './project-experience.js';
import { exclusiveFixtureSourceStatus, fixtureObservations, fixtureSources, ingestFixtureSource, planObservationsCurrent, planningObservations,
  revokeFixtureSourceGrant, setFixtureSourceGrant } from './fixture-sources.js';
import { acceptsLocalTask, allowsLocalProject, holdLocalPlacement, isFreshLocalOffer, localFixtureNode,
  localFixtureNodeId, localPlacement, localProjectGrant, placedCapacity, setLocalPlacementState } from './local-placement.js';
import type { LocalNode } from './local-placement.js';
import { localPlannerGrant, localPlannerWindow, localPlanningAllowance, recordLocalPlanningAllowance } from './local-planner.js';
import { deploymentRequest, deploymentUnits, localDeployment, manifestDigest, matchesDeployment, projectDeployments } from './local-deployments.js';
import type { Deployment, LocalDeploymentProbe } from './local-deployments.js';
import { dshRequestMandate, eligibleWorkRequests, projectWorkRequests, proposeWorkRequest, respondToWorkRequest,
  taskWorkRequest, transferWorkRequest } from './work-requests.js';
import { feedbackReceipts, pendingSupportReviews, recordCustomerFeedback, reviewCustomerFeedback } from './customer-feedback.js';
import { ownerMessageReceipt, ownerMessages, recordOwnerMessage } from './owner-messages.js';
import { diagnosePublicationReach, publicationReachReports, recordPublicationEngagement } from '../business/editorial/index.js';
import { resolveWechatReader, saveWechatRead, validWechatReadDate, wechatGrant, wechatReadHistory } from '../business/editorial/index.js';
import type { WechatReadGrant, WechatReader, WechatReaderFor, WechatReadResult } from '../business/editorial/index.js';
import { cancelWechatBackfillsForGrant, claimWechatBackfill, finishWechatBackfill, scheduleWechatBackfill,
  wechatBackfillHistory } from '../business/editorial/index.js';
import { diagnoseWechatReach, wechatReachReports } from '../business/editorial/index.js';
import type { WorkRequestRow } from './work-requests.js';
import { advanceCadences, initializeCadence, priorCadence, supportsRecurrence } from './recurring-commitments.js';
import { latestProjectBriefs, ownerRiskSnapshot, pendingOwnerDecisions, produceProjectBrief,
  projectBriefs, scheduleProjectBrief } from './owner-reports.js';
import { budgetExposure } from './resource-budget.js';
import { financeReceipts, projectFinance, recordFinanceReceipt, sharedFinance } from './finance.js';
import { claimGitHubReleasePoll, configureGitHubReleaseSource, finishGitHubReleasePoll, githubReleasePollIsCurrent,
  githubReleaseSource } from './github-release-observer.js';
import type { GitHubPollClaim, GitHubPollResult } from './github-release-observer.js';
import { snapshotRepository } from './workspace-snapshot.js';
import type { WorkspaceSnapshotConfig } from './workspace-snapshot.js';
import { assessCodexQuota, codexQuotaCeiling } from './codex-quota.js';
import type { CodexQuotaReading } from './codex-quota.js';
import { IdeaExploration } from '../business/lab/index.js';

type Scope = ProjectScope;
type ProjectRow = {
  owner_id: string; id: string; title: string; workspace: string; steward_id: string;
  state: Project['state']; version: number; priority: number; purpose: string | null;
  report_interval_ms: number | null;
};
type GoalRow = {
  id: string; title: string; baseline: string; target: string; criteria: string;
  review_interval_ms: number; version: number; kind: Goal['kind']; achieved: number; window_commitment_id: string | null;
};
type DecisionRow = {
  id: string; digest: string; verdict: Decision['verdict']; reason: string; entity_version: number | null;
};
type DispatchRow = {
  id: string; owner_id: string; project_id: string; task_id: string; operation_id: string; lease_epoch: number;
  goal_id: string; goal_version: number; plan_id: string; mandate_version: number; reserve_units: number; instruction: string;
  task_kind: FixtureTaskKind; commitment_id: string | null; criteria: string;
};
type PublicationRow = {
  id: string; goal_id: string; goal_version: number; charter_revision: number; expires_at: number;
  channel_id: string; revision_digest: string; digest: string; windows: string;
  experiment_id: string | null;
  state: 'proposed' | 'authorized' | 'publishing' | 'published' | 'unknown' | 'cancelled';
};
type MeasurementRow = MeasurementRequest & {
  commitmentId: string; goalId: string; goalVersion: number; charterRevision: number; retryDeadline: number;
};
type Outcome = Pick<Decision, 'verdict' | 'reason' | 'entityVersion'> & { unchanged?: true };
type PlanningFailure = { failures: number; reason: 'planning_error' | 'invalid_plan'; retryAt: number | null };
type PlanningHold = { reason: string; retryAt?: number };
type LocalPlanningAdmission = { mode: 'fixture' } | { mode: 'hold'; hold: PlanningHold }
  | { mode: 'model'; model: string; version: number };
const leaseMs = 30_000;
const modelTextLeaseMs = 45_000;
const agingMs = 3_600_000;
const publicationRecheckDelays = [1_000, 5_000];
const planningRetryDelays = [5_000, 30_000];

export class CommandConflict extends Error {}

function fromRow(row: ProjectRow): Project {
  return {
    ownerId: row.owner_id, id: row.id, title: row.title, workspace: row.workspace, stewardId: row.steward_id,
    state: row.state, version: row.version, priority: row.priority, purpose: row.purpose,
    reportIntervalMs: row.report_interval_ms,
  };
}

export const defaultSessionReuseMaxAgeMs = 7 * 24 * 60 * 60 * 1000;

export class Governance {
  private readonly leaseOwner = randomUUID();
  private departmentCommitEffects?: Array<()=>void>;
  private readonly blockedSharedUntil = new Map<string,{at:number; reason:string}>();

  constructor(private readonly storage: Storage, private readonly clock: Clock = systemClock,
    private readonly localNode: LocalNode = localFixtureNode(), private readonly healthProbe?: LocalDeploymentProbe,
    private readonly workspace?: WorkspaceSnapshotConfig) {}

  command(actorId: string, raw: unknown): Decision {
    const ownerId = id.parse(actorId);
    const command = ownerCommandSchema.parse(raw);
    return this.storage.transaction(() => this.decideCommand(ownerId, command));
  }

  private decideCommand(ownerId: string, command: OwnerCommand): Decision {
    const scope = { ownerId, projectId: command.projectId };
    // The strict, typed schema reconstructs objects in schema order before hashing.
    const digest = createHash('sha256').update(JSON.stringify(command)).digest('hex');
    const db = this.storage.db;
    const previous = db.prepare('SELECT * FROM decisions WHERE actor_id=? AND command_id=?')
      .get(ownerId, command.commandId) as DecisionRow | undefined;
    if (previous) {
      if (previous.digest !== digest) throw new CommandConflict('command_id_payload_mismatch');
      return {
        decisionId: previous.id, verdict: previous.verdict, reason: previous.reason,
        entityVersion: previous.entity_version,
      };
    }
    const now = this.clock.now();
    const decisionId = randomUUID();
    const { unchanged, ...outcome } = this.apply(scope, command, now);
    db.prepare(`INSERT INTO decisions
        (id, actor_id, command_id, project_id, type, digest, verdict, reason, entity_version, recorded_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      decisionId, ownerId, command.commandId, command.projectId, command.type, digest,
      outcome.verdict, outcome.reason, outcome.entityVersion, now,
    );
    if (outcome.verdict === 'allow' && !unchanged && command.type !== 'CaptureIdea') {
      this.recordEvent(scope, command.type, decisionId, { entityVersion: outcome.entityVersion }, now);
      this.wake(scope, now, command.type);
    }
    return { decisionId, ...outcome };
  }

  recordOwnerMessage(actorId: string, raw: unknown) {
    const ownerId = id.parse(actorId);
    const message = ownerMessageSchema.parse(raw);
    return this.storage.transaction(() => recordOwnerMessage(this.storage.db, ownerId, message, this.clock.now()));
  }

  confirmOwnerMessage(actorId: string, raw: unknown) {
    const ownerId = id.parse(actorId);
    const { messageId, proposalDigest } = ownerMessageConfirmationSchema.parse(raw);
    const db = this.storage.db;
    return this.storage.transaction(() => {
      const now = this.clock.now();
      const message = ownerMessageReceipt(db, ownerId, messageId, now);
      if (!message || !message.proposal || message.proposalDigest !== proposalDigest
        || (message.state !== 'awaiting_confirmation' && message.state !== 'confirmed')) {
        return { status: 'denied' as const, reason: 'owner_message_not_confirmable' };
      }
      const decision = this.decideCommand(ownerId, ownerCommandSchema.parse(message.proposal));
      if (message.state !== 'confirmed') {
        db.prepare('UPDATE owner_messages SET decision_id=?,confirmed_at=? WHERE owner_id=? AND message_id=?')
          .run(decision.decisionId, now, ownerId, messageId);
      }
      return { status: 'confirmed' as const, decision };
    });
  }

  ownerMessages(ownerId: string, after: number, limit = 100, recent = false, ids?: string[]) {
    return ownerMessages(this.storage.db, ownerId, after, limit, false, this.clock.now(), undefined, recent, ids);
  }

  departmentTransaction<T>(operation: () => T): T {
    if (this.storage.db.isTransaction) {
      const effects=this.departmentCommitEffects, start=effects?.length ?? 0;
      try { return operation(); } catch (error) { effects?.splice(start); throw error; }
    }
    const effects:Array<()=>void>=[];
    this.departmentCommitEffects=effects;
    let value:T;
    try { value=this.storage.transaction(operation); }
    finally { this.departmentCommitEffects=undefined; }
    for (const effect of effects) effect();
    return value;
  }

  /** An in-memory stop signal cannot be rolled back. Fire it only when the
   * surrounding durable intent is committed. If a domain has borrowed an
   * unmanaged synchronous SQLite transaction, recheck its exact committed row
   * on the next microtask, rather than assuming the caller committed. */
  afterDepartmentCommit(effect:()=>void,stillCurrent?:()=>boolean):void {
    const apply=()=>{
      try { if (!stillCurrent||stillCurrent())effect(); }
      catch { /* Intent remains durable; the observer can settle it next. */ }
    };
    if (!this.storage.db.isTransaction) { apply(); return; }
    if (this.departmentCommitEffects) this.departmentCommitEffects.push(apply);
    else if(stillCurrent)queueMicrotask(()=>{ if(!this.storage.db.isTransaction)apply(); });
  }

  // Internal department command. The Owner control API only exposes reports for reading.
  reportFromDepartment(owner: string, raw: unknown) {
    const ownerId = id.parse(owner);
    const report = departmentReportSchema.parse(raw);
    const scope = { ownerId, projectId: report.projectId };
    return this.departmentTransaction(() => {
      const now = this.clock.now();
      const result = recordDepartmentReport(this.storage.db, scope, report, now);
      if (result.status === 'recorded') this.recordEvent(scope, 'department.report_recorded', report.reportId,
        { department: report.department, kind: report.kind, causationId: report.causationId }, now);
      return result;
    });
  }

  recordProductOperations(ownerId: string, projectId: string, input: unknown) {
    const snapshot = productOperationsSnapshot.parse(input);
    return this.departmentTransaction(() => {
      const scope = { ownerId, projectId };
      const now = this.clock.now();
      const project = this.project(scope);
      const assignment = projectDepartment(this.storage.db, scope);
      const deny = (reason: string) => ({ status: 'denied' as const, reason });
      if (!project) return deny('project_not_found');
      if (assignment?.department !== 'business') return deny('product_not_assigned_to_operations');
      if (project.state !== 'active' || assignment.stoppedAt !== null || (assignment.pauseUntil ?? 0) > now)
        return deny('product_not_active');
      if (snapshot.capturedAt > now) return deny('invalid_report_time');
      const digest = createHash('sha256').update(JSON.stringify([projectId, snapshot])).digest('hex');
      const reportId = 'product-ops-' + digest;
      // Compare original observations, not a summary derived from a moving baseline or an older build.
      const lookup = this.storage.db.prepare(`SELECT body FROM department_reports
        WHERE owner_id=? AND report_id=? AND project_id=? AND department='business' AND fact_key=?`);
      const observation = (id: string) => {
        const row = lookup.get(ownerId, id, projectId, productOperationsFact);
        return row ? (JSON.parse(String(row.body)) as DepartmentReport).productOperations : undefined;
      };
      const original = observation(reportId);
      if (original) return JSON.stringify(original) === JSON.stringify(snapshot)
        ? { status: 'duplicate' as const, reportId } : deny('report_identity_conflict');
      if (now - snapshot.capturedAt > productOperationsMaxAge) return deny('snapshot_expired');
      if (isEmptySnapshot(snapshot)) return deny('snapshot_empty');
      const latest = this.storage.db.prepare(`SELECT delivered_at,body FROM department_reports
        WHERE owner_id=? AND project_id=? AND department='business' AND fact_key=? AND superseded_at IS NULL`)
        .get(ownerId, projectId, productOperationsFact);
      const prior = latest ? JSON.parse(String(latest.body)) as DepartmentReport : undefined;
      if (prior?.createdAt === snapshot.capturedAt) return deny('snapshot_time_conflict');
      const previous = prior?.productOperations && now - prior.createdAt <= productOperationsMaxAge ? prior : undefined;
      // Only an actual digest covers a refresh. Multiple imports before the first digest must still report once.
      const refresh = previous?.productOperations && sameOperationsSignal(previous.productOperations, snapshot);
      const coveredBy = refresh ? (latest?.delivered_at != null ? previous.reportId : previous.productOperationsCoveredBy) : undefined;
      // Carry one reference, not a chain: repeated 0/6 readings must not hide the preceding 2/8.
      const baselineId = refresh ? previous.evidenceRefs[0] : previous?.reportId;
      const baseline = baselineId && refresh ? observation(baselineId) : previous?.productOperations;
      const compare = baselineId && baseline && now - baseline.capturedAt <= productOperationsMaxAge ? baseline : undefined;
      return this.reportFromDepartment(ownerId, {
        reportId, projectId, department: 'business', factKey: productOperationsFact,
        causationId: reportId, createdAt: snapshot.capturedAt, kind: 'result', urgency: 'digest',
        summary: summarizeProductOperations(snapshot, compare), evidenceRefs: compare && baselineId ? [baselineId] : [],
        productOperations: snapshot,
        ...(coveredBy ? { productOperationsCoveredBy: coveredBy } : {}),
      });
    });
  }

  latestProductOperations(ownerId: string) {
    const rows = this.storage.db.prepare(`SELECT r.body FROM department_reports r
      JOIN project_department d ON d.owner_id=r.owner_id AND d.project_id=r.project_id
      WHERE r.owner_id=? AND r.department='business' AND r.fact_key=? AND r.superseded_at IS NULL
      AND d.department='business' AND d.stopped_at IS NULL`).all(ownerId, productOperationsFact);
    return rows.map(row => {
      const report = JSON.parse(String(row.body)) as DepartmentReport;
      const snapshot = report.productOperations;
      const summary = snapshot ? currentOperationsSummary(snapshot, report.summary, this.clock.now()) : report.summary;
      return { projectId: report.projectId, reportId: report.reportId, summary, snapshot };
    });
  }

  departmentReports(ownerId: string, after: number, limit = 100) {
    return departmentReports(this.storage.db, ownerId, after, limit, this.clock.now());
  }

  topicRounds(ownerId: string) {
    return topicRounds(this.storage.db, ownerId, this.clock.now());
  }

  secretaryFeed(ownerId: string, after: number, limit = 100, recent = false) {
    return secretaryFeed(this.storage.db, ownerId, after, limit, this.clock.now(), recent);
  }

  projectDirectives(ownerId: string, projectId: string) {
    const scope = { ownerId, projectId };
    if (this.project(scope)) return projectDirectives(this.storage.db, scope);
  }

  produceDueSecretary(): boolean {
    return this.storage.transaction(() => {
      const db = this.storage.db;
      const now = this.clock.now();
      const expired = db.prepare(`SELECT x.owner_id AS ownerId,x.project_id AS projectId FROM project_department x
        JOIN projects p ON p.owner_id=x.owner_id AND p.id=x.project_id WHERE x.pause_until<=? AND x.stopped_at IS NULL
          AND p.state='paused' AND NOT EXISTS (SELECT 1 FROM responsibility_transfers t
            WHERE t.owner_id=x.owner_id AND t.project_id=x.project_id AND t.state='pending')`).all(now) as unknown as Scope[];
      for (const scope of expired) {
        db.prepare('UPDATE project_department SET pause_until=NULL WHERE owner_id=? AND project_id=?').run(scope.ownerId, scope.projectId);
        db.prepare("UPDATE projects SET state='active',version=version+1,updated_at=? WHERE owner_id=? AND id=?")
          .run(now, scope.ownerId, scope.projectId);
        this.recordEvent(scope, 'project.directive_pause_elapsed', scope.projectId, {}, now);
        this.wake(scope, now, 'directive_pause_elapsed');
      }
      return produceSecretaryBriefs(db, now) || expired.length > 0;
    });
  }

  ownerTitle(ownerId: string) { return ownerTitle(this.storage.db, ownerId); }

  setOwnerTitle(ownerId: string, title: string | null) { return setOwnerTitle(this.storage.db, ownerId, title, this.clock.now()); }

  workspaceSettings(ownerId: string) {
    const row = this.storage.db.prepare('SELECT roots, session_reuse_max_age_ms, version FROM workspace_settings WHERE owner_id=?').get(ownerId);
    return row ? { roots: JSON.parse(String(row.roots)) as string[], sessionReuseMaxAgeMs: Number(row.session_reuse_max_age_ms),
      version: Number(row.version) } : { roots: [] as string[], sessionReuseMaxAgeMs: defaultSessionReuseMaxAgeMs, version: 0 };
  }

  /** Replaces the owner's project roots and session reuse window; returns undefined when expectedVersion is stale. */
  setWorkspaceSettings(ownerId: string, settings: { roots: string[]; sessionReuseMaxAgeMs: number; expectedVersion: number }) {
    return this.storage.transaction(() => {
      const current = this.workspaceSettings(ownerId);
      if (current.version !== settings.expectedVersion) return undefined;
      this.storage.db.prepare(`INSERT INTO workspace_settings VALUES (?, ?, ?, 1, ?)
        ON CONFLICT(owner_id) DO UPDATE SET roots=excluded.roots, session_reuse_max_age_ms=excluded.session_reuse_max_age_ms,
          version=workspace_settings.version+1, updated_at=excluded.updated_at`)
        .run(ownerId, JSON.stringify(settings.roots), settings.sessionReuseMaxAgeMs, this.clock.now());
      return this.workspaceSettings(ownerId);
    });
  }

  sessionPins(ownerId: string) {
    return this.storage.db.prepare('SELECT project_id, tool, session_id, pinned_at FROM project_session_pins WHERE owner_id=?').all(ownerId)
      .map(row => ({ projectId: String(row.project_id), tool: String(row.tool) as 'codex' | 'claude' | 'dsh',
        sessionId: String(row.session_id), pinnedAt: Number(row.pinned_at) }));
  }

  /** Pins the session that later work on a project continues, or clears the pin; false when the project is unknown. */
  pinSession(ownerId: string, projectId: string, pin: { tool: 'codex' | 'claude' | 'dsh'; sessionId: string } | null) {
    return this.storage.transaction(() => {
      if (!this.project({ ownerId, projectId })) return false;
      const db = this.storage.db;
      const now = this.clock.now();
      if (pin) {
        db.prepare(`INSERT INTO project_session_pins VALUES (?, ?, ?, ?, ?) ON CONFLICT(owner_id, project_id)
          DO UPDATE SET tool=excluded.tool, session_id=excluded.session_id, pinned_at=excluded.pinned_at`)
          .run(ownerId, projectId, pin.tool, pin.sessionId, now);
      } else db.prepare('DELETE FROM project_session_pins WHERE owner_id=? AND project_id=?').run(ownerId, projectId);
      this.recordEvent({ ownerId, projectId }, pin ? 'project.session_pinned' : 'project.session_unpinned', projectId, pin ?? {}, now);
      return true;
    });
  }

  projectWorkspaces(ownerId: string) {
    return this.storage.db.prepare('SELECT id, workspace FROM projects WHERE owner_id=? ORDER BY id').all(ownerId)
      .map(row => ({ id: String(row.id), workspace: String(row.workspace) }));
  }

  status(ownerId: string, projectId?: string, now = this.clock.now()) {
    const db = this.storage.db;
    const offer = this.localNode(now);
    const projects = db.prepare('SELECT * FROM projects WHERE owner_id=? AND (? IS NULL OR id=?) ORDER BY id')
      .all(ownerId, projectId ?? null, projectId ?? null) as unknown as ProjectRow[];
    return projects.map(row => {
      const scope = { ownerId, projectId: row.id };
      const budget = db.prepare('SELECT limit_units FROM budget_accounts WHERE owner_id=? AND project_id=?')
        .get(ownerId, row.id);
      const brief = db.prepare('SELECT next_at FROM project_brief_schedule WHERE owner_id=? AND project_id=?')
        .get(ownerId, row.id);
      const wake = db.prepare('SELECT due_at, generation, reasons FROM wakeups WHERE owner_id=? AND project_id=? AND pending=1')
        .get(ownerId, row.id);
      const failure = this.planningFailure(scope);
      const modelGrant = localPlannerGrant(db, scope);
      const tasks = db.prepare(`SELECT t.id, t.goal_id AS goalId, t.goal_version AS goalVersion,
        CASE WHEN t.state='unknown' THEN 'blocked' ELSE t.state END AS state,
        d.state AS dispatchState, pl.state AS placementState, pl.node_id AS nodeId,d.dsh_session_id AS dshSessionId,
        d.stop_requested_at AS stopRequestedAt,d.id AS dispatchId,d.operation_id AS operationId,
        reservation.state AS reservationState,
        t.updated_at AS updatedAt FROM tasks t
        LEFT JOIN dispatches d ON d.id=(SELECT x.id FROM dispatches x WHERE x.task_id=t.id ORDER BY x.attempt DESC LIMIT 1)
        LEFT JOIN local_placements pl ON pl.dispatch_id=d.id
        LEFT JOIN reservations reservation ON reservation.dispatch_id=d.id
        WHERE t.owner_id=? AND t.project_id=? ORDER BY t.created_at, t.id`)
        .all(ownerId, row.id);
      const outcomes = db.prepare(`SELECT id, goal_id AS goalId, goal_version AS goalVersion,
        evaluation_id AS evaluationId, contribution, recorded_at AS recordedAt
        FROM outcomes WHERE owner_id=? AND project_id=? ORDER BY recorded_at, id`).all(ownerId, row.id);
      const commitments = db.prepare(`SELECT c.id, c.goal_id AS goalId, c.goal_version AS goalVersion,
        c.deliverable, c.due_at AS dueAt, c.evaluation_id AS evaluationId, e.recorded_at AS fulfilledAt,
        disposition.reason AS decisionReason, disposition.decided_at AS decidedAt,
        m.publication_id AS publicationId, m.metric_version AS metricVersion, m.window_end AS windowEnd,
        recurring.window_start AS commitmentWindowStart, recurring.window_end AS commitmentWindowEnd,
        m.retry_deadline AS retryDeadline, observed.value AS metricValue, observed.observed_at AS observedAt,
        observed.source_revision AS metricSourceRevision, observed.unknown_reason AS metricUnknownReason,
        CASE WHEN observed.source_revision=1 THEN 'independent_fixture_verification'
          WHEN observed.source_revision>1 THEN 'owner_fixture_revision' END AS metricSource,
        CASE WHEN m.commitment_id IS NULL THEN NULL WHEN observed.quality IS NOT NULL THEN observed.quality
          WHEN m.window_end>? THEN 'not_mature' ELSE 'unknown' END AS metricQuality,
        CASE WHEN disposition.disposition IS NOT NULL THEN disposition.disposition
          WHEN c.evaluation_id IS NOT NULL THEN 'fulfilled' WHEN c.due_at<=? THEN 'overdue' ELSE 'pending' END AS state
        FROM commitments c LEFT JOIN evaluations e ON e.owner_id=c.owner_id AND e.project_id=c.project_id
          AND e.id=c.evaluation_id
        LEFT JOIN commitment_dispositions disposition ON disposition.owner_id=c.owner_id AND disposition.project_id=c.project_id
          AND disposition.commitment_id=c.id
        LEFT JOIN measurement_specs m ON m.owner_id=c.owner_id AND m.project_id=c.project_id AND m.commitment_id=c.id
        LEFT JOIN commitment_windows recurring ON recurring.owner_id=c.owner_id AND recurring.project_id=c.project_id
          AND recurring.commitment_id=c.id
        LEFT JOIN fixture_metric_revisions observed ON observed.owner_id=c.owner_id AND observed.project_id=c.project_id
          AND observed.commitment_id=c.id AND observed.source_revision=(
            SELECT max(r.source_revision) FROM fixture_metric_revisions r
            WHERE r.owner_id=c.owner_id AND r.project_id=c.project_id AND r.commitment_id=c.id
          )
        WHERE c.owner_id=? AND c.project_id=? ORDER BY c.due_at, c.id`).all(now, now, ownerId, row.id);
      const publications = db.prepare(`SELECT p.id, p.state, p.channel_id AS channelId, p.revision_id AS revisionId,
        x.experiment_id AS experimentId,
        p.digest, p.expires_at AS expiresAt, r.external_id AS externalId, r.published_at AS publishedAt,
        q.checks AS reconciliationChecks, q.due_at AS nextReconciliationAt, q.last_reason AS reconciliationReason
        FROM publications p LEFT JOIN publication_receipts r
          ON p.owner_id=r.owner_id AND p.project_id=r.project_id AND p.id=r.publication_id
        LEFT JOIN fixture_experiment_publications x ON x.owner_id=p.owner_id AND x.project_id=p.project_id AND x.publication_id=p.id
        LEFT JOIN fixture_publication_reconciliation q ON q.dispatch_id=(
          SELECT d.id FROM dispatches d WHERE d.task_id=p.task_id ORDER BY d.attempt DESC LIMIT 1
        )
        WHERE p.owner_id=? AND p.project_id=? ORDER BY p.created_at, p.id`).all(ownerId, row.id);
      return {
        ...fromRow(row), departmentStatus: projectDepartment(db, scope) ?? null, responsibility: this.responsibility(scope) ?? null, commitments, publications, experiments: projectExperiments(db, scope),
        ...projectDeployments(db, scope),
        workRequests: projectWorkRequests(db, scope, now),
        pendingTransfer: db.prepare(`SELECT id,target_employee_id AS targetEmployeeId,expires_at AS expiresAt
          FROM responsibility_transfers WHERE owner_id=? AND project_id=? AND state='pending'`).get(ownerId, row.id) ?? null,
        goals: this.goals(scope).map(goal => ({
          ...goal,
          state: goal.achieved ? 'achieved' : row.state === 'draft' ? 'proposed' : row.state,
        })),
        budgetUnits: budget?.limit_units ?? null, committedUnits: budgetExposure(db, ownerId, row.id).committedUnits, tasks, outcomes,
        finance: projectFinance(db, scope),
        nextBriefAt: brief?.next_at ?? null,
        localNodeAccess: { ...localProjectGrant(db, scope, offer, now), ...placedCapacity(db, offer.nodeId, scope) },
        localPlanner: modelGrant ? { ...modelGrant, ...localPlannerWindow(db, scope, now) } : null,
        planningFailure: failure ? { ...failure } : null,
        wake: wake ? { dueAt: wake.due_at, generation: wake.generation, reasons: JSON.parse(String(wake.reasons)) } : null,
      };
    });
  }

  portfolioBudget(ownerId: string) {
    return { limitUnits: this.portfolioLimit(ownerId), ...budgetExposure(this.storage.db, ownerId) };
  }

  localCapacity() {
    const now = this.clock.now();
    const offer = this.localNode(now);
    const capacity = placedCapacity(this.storage.db, localFixtureNodeId);
    const ready = isFreshLocalOffer(offer, now);
    return { nodeId: localFixtureNodeId, ready, slots: ready ? offer.slots : 0, ...capacity };
  }

  laboratoryCapacity(ownerId: string, projectId: string) {
    const now = this.clock.now(), scope = { ownerId, projectId }, offer = this.localNode(now);
    const access = localProjectGrant(this.storage.db, scope, offer, now);
    return { ...this.localCapacity(), projectSlots: isFreshLocalOffer(offer, now) && allowsLocalProject(offer, scope) ? access.slots : 0,
      projectUsed: placedCapacity(this.storage.db, offer.nodeId, scope).used, grantVersion: access.grant?.version ?? null,
      capabilityVersion: offer.capabilityVersion };
  }

  ideas(ownerId: string) {
    return new IdeaExploration(this.storage.db, this, { now: () => this.clock.now() }).list(ownerId);
  }

  sources(ownerId: string) {
    return fixtureSources(this.storage.db, ownerId);
  }

  observations(ownerId: string, after: number, limit = 100) {
    return fixtureObservations(this.storage.db, ownerId, after, this.clock.now(), limit);
  }

  dshSourceStatus(ownerId: string, sourceId: string, projectId: string) {
    if (githubReleaseSource(this.storage.db, ownerId, sourceId)) return;
    return exclusiveFixtureSourceStatus(this.storage.db, ownerId, sourceId, projectId);
  }

  ingestSourceEvent(actorId: string, source: string, raw: unknown, exclusiveProjectId?: string) {
    const ownerId = id.parse(actorId);
    const sourceId = id.parse(source);
    const event = fixtureSourceEventSchema.parse(raw);
    return this.storage.transaction(() => {
      if (githubReleaseSource(this.storage.db, ownerId, sourceId)) return { state: 'denied', reason: 'source_not_granted' } as const;
      const now = this.clock.now();
      return ingestFixtureSource(this.storage.db, ownerId, sourceId, event, now, scope => {
        this.observationReceived(scope, sourceId, event.eventId, event.sequence, now);
      }, exclusiveProjectId);
    });
  }

  private observationReceived(scope: Scope, sourceId: string, eventId: string, sourceSequence: number, now: number) {
    this.recordEvent(scope, 'observation.received', eventId, { sourceId, sourceSequence }, now);
    this.wake(scope, now, 'observation_received');
  }

  claimGitHubReleasePoll(ownerId: string) {
    return this.storage.transaction(() => claimGitHubReleasePoll(this.storage.db, ownerId, this.clock.now()));
  }

  githubReleasePollIsCurrent(claim: GitHubPollClaim) {
    return githubReleasePollIsCurrent(this.storage.db, claim, this.clock.now());
  }

  submitGitHubReleasePoll(claim: GitHubPollClaim, readingResult: GitHubPollResult): boolean {
    const { ownerId, sourceId } = claim;
    const db = this.storage.db;
    return this.storage.transaction(() => {
      const now = this.clock.now();
      const result = readingResult.kind === 'observed' && readingResult.readings.some(reading => reading.observedAt > now)
        ? { kind: 'unavailable' as const } : readingResult;
      if (!finishGitHubReleasePoll(db, claim, result, now)) return false;
      if (result.kind === 'gap') {
        const changed = db.prepare('UPDATE fixture_sources SET highest_sequence=cursor+1 WHERE owner_id=? AND id=? AND highest_sequence=cursor')
          .run(ownerId, sourceId).changes;
        if (changed) {
          this.recordEvent(claim, 'source.gap_detected', sourceId, { repository: claim.repository }, now);
          this.cancelPlansUsingSource(claim, sourceId, 'source_gap_detected', now);
          this.wake(claim, now, 'source_gap_detected');
        }
      } else if (result.kind === 'observed') {
        const cursor = db.prepare('SELECT cursor,highest_sequence FROM fixture_sources WHERE owner_id=? AND id=?')
          .get(ownerId, sourceId);
        let sequence = Number(cursor!.cursor);
        const resolvingGap = Number(cursor!.highest_sequence) > sequence;
        const known = db.prepare('SELECT 1 FROM fixture_source_inbox WHERE owner_id=? AND source_id=? AND event_id=?');
        for (const reading of result.readings) {
          if (known.get(ownerId, sourceId, reading.eventId)) continue;
          const event = fixtureSourceEventSchema.parse({ ...reading, sequence: ++sequence });
          const receipt = ingestFixtureSource(db, ownerId, sourceId, event, now, scope => {
            this.observationReceived(scope, sourceId, event.eventId, event.sequence, now);
          }, claim.projectId);
          if (receipt.state !== 'accepted') throw new Error('GitHub release observation was rejected');
        }
        if (resolvingGap) {
          db.prepare('UPDATE fixture_sources SET highest_sequence=cursor WHERE owner_id=? AND id=? AND highest_sequence>cursor')
            .run(ownerId, sourceId);
          this.recordEvent(claim, 'source.gap_resolved', sourceId, { cursor: sequence, rebaselined: claim.baseline }, now);
          this.wake(claim, now, 'source_gap_resolved');
        }
      }
      return true;
    });
  }

  claimPlanning(): PlanningInput | undefined {
    const db = this.storage.db;
    return this.storage.transaction(() => {
      const now = this.clock.now();
      const row = db.prepare(`SELECT p.*,w.pending,w.generation,w.reasons,w.due_at,w.claim_token,w.claim_due_at,
          w.claim_reasons,w.claim_generation
        FROM wakeups w JOIN projects p ON p.owner_id=w.owner_id AND p.id=w.project_id
        JOIN responsibilities r ON r.owner_id=p.owner_id AND r.project_id=p.id
        WHERE p.state='active' AND (w.claim_expires_at IS NULL OR w.claim_expires_at<=?)
          AND NOT EXISTS (SELECT 1 FROM responsibility_transfers tr WHERE tr.owner_id=p.owner_id AND tr.project_id=p.id AND tr.state='pending')
          AND ((w.pending=1 AND w.due_at<=?) OR w.claim_token IS NOT NULL)
        ORDER BY min(3, p.priority + max(0, (? - min(w.due_at,coalesce(w.claim_due_at,w.due_at)))/?)) DESC,
          min(w.due_at,coalesce(w.claim_due_at,w.due_at)),p.owner_id,p.id LIMIT 1`)
        .get(now, now, now, agingMs) as (ProjectRow & { pending: number; generation: number; reasons: string; due_at: number;
          claim_token: string | null; claim_due_at: number | null; claim_reasons: string | null; claim_generation: number | null }) | undefined;
      if (!row) return;
      const scope = { ownerId: row.owner_id, projectId: row.id };
      const responsibility = this.responsibility(scope)!;
      const token = randomUUID();
      const consumePending = row.pending === 1 && row.due_at <= now;
      const dueAt = row.claim_token ? Math.min(row.claim_due_at ?? now, consumePending ? row.due_at : now) : row.due_at;
      const reasons = [...new Set<string>([
        ...(row.claim_token ? JSON.parse(row.claim_reasons ?? '["planning_interrupted"]') as string[] : []),
        ...(consumePending ? JSON.parse(row.reasons) as string[] : []),
      ])];
      const generation = consumePending ? row.generation : (row.claim_generation ?? row.generation);
      db.prepare(`UPDATE wakeups SET pending=?,claim_token=?,claim_expires_at=?,claim_due_at=?,claim_reasons=?,claim_generation=?
        WHERE owner_id=? AND project_id=?`)
        .run(consumePending ? 0 : row.pending, token, timeAfter(now, planningLeaseMs), dueAt, JSON.stringify(reasons), generation,
          scope.ownerId, scope.projectId);
      const cadence = advanceCadences(db, scope, now);
      for (const window of cadence.created) this.recordEvent(scope, 'commitment.window_opened', token, window, now);
      if (cadence.next !== null) this.wake(scope, cadence.next, 'commitment_window');
      const goals = this.goals(scope, now);
      const observations = planningObservations(db, scope, now);
      const memories = planningMemories(db, scope, now);
      const failure = this.planningFailure(scope);
      const planningDeferred = !!failure && (failure.retryAt === null || failure.retryAt > now);
      this.recordEvent(scope, 'planning.claimed', token, {
        generation, projectVersion: row.version, responsibility, reasons, dueAt, planningDeferred,
        observations: observations.map(({ sourceId, eventId }) => ({ sourceId, eventId })),
        memoryIds: memories.map(memory => memory.memoryId),
        ...(row.claim_token ? { interruptedClaim: row.claim_token } : {}),
        ...(reasons.includes('scheduled_review') && dueAt < now ? { missedWindow: { from: dueAt, to: now } } : {}),
      }, now);
      return {
        ...scope, token, generation, project: fromRow(row), responsibility,
        goals, reasons, observations, memories, planningDeferred,
        authorizedGoalIds: goals.filter(goal => this.mandate(scope, goal.id, now, goal.criteria.kind)).map(goal => goal.id),
      };
    });
  }

  submitPlanning(input: PlanningInput, rawResult: unknown): boolean {
    return this.finishPlanning(input, rawResult, false);
  }

  timeoutPlanning(input: PlanningInput): void {
    this.finishPlanning(input, undefined, true);
  }

  holdPlanning(input: PlanningInput, hold: PlanningHold): void {
    this.finishPlanning(input, undefined, false, hold);
  }

  admitLocalPlanning(input: PlanningInput, transportAvailable: boolean): LocalPlanningAdmission {
    const db = this.storage.db;
    return this.storage.transaction(() => {
      const grant = localPlannerGrant(db, input);
      if (!grant) return { mode: 'fixture' };
      const hold = (reason: string, retryAt?: number): LocalPlanningAdmission => ({ mode: 'hold', hold: { reason, retryAt } });
      const now = this.clock.now();
      if (grant.revokedAt !== null || grant.expiresAt <= now) return hold('local_planner_grant_inactive');
      if (!transportAvailable) return hold('local_planner_unavailable');
      if (!input.authorizedGoalIds.length) return { mode: 'fixture' };
      if (!this.localPlanningMayContinue(input, grant.version)) return hold('local_planner_context_changed');
      if (!this.hasBudget(input, 1) || !localProjectGrant(db, input, this.localNode(now), now).slots) {
        return hold('local_planner_no_dispatch_budget');
      }
      const window = localPlannerWindow(db, input, now);
      if (window.usedCalls >= grant.maxCallsPerDay) return hold('local_planner_daily_limit', window.resetAt);
      const allowance = localPlanningAllowance(db, input.ownerId, now);
      if (allowance && allowance.status !== 'available') return hold(`local_planning_allowance_${allowance.status}`);
      const charged = db.prepare(`INSERT INTO local_planner_calls(claim_token,owner_id,project_id,model,grant_version,started_at,allowance_version)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(claim_token) DO NOTHING`)
        .run(input.token, input.ownerId, input.projectId, grant.model, grant.version, now, allowance?.version ?? null);
      if (!charged.changes) return hold('local_planner_claim_already_used');
      this.recordEvent(input, 'planning.model_call_reserved', input.token, { model: grant.model, grantVersion: grant.version,
        allowanceVersion: allowance?.version ?? null }, now);
      return { mode: 'model', model: grant.model, version: grant.version };
    });
  }

  localPlanningMayContinue(input: PlanningInput, grantVersion: number): boolean {
    const now = this.clock.now();
    const db = this.storage.db;
    const grant = localPlannerGrant(db, input);
    if (!grant || grant.version !== grantVersion || grant.revokedAt !== null || grant.expiresAt <= now) return false;
    if (!db.prepare(`SELECT 1 FROM wakeups WHERE owner_id=? AND project_id=? AND claim_token=? AND claim_expires_at>?`)
      .get(input.ownerId, input.projectId, input.token, now)) return false;
    const reserved = db.prepare('SELECT allowance_version FROM local_planner_calls WHERE claim_token=? AND owner_id=? AND project_id=?')
      .get(input.token, input.ownerId, input.projectId);
    if (reserved) {
      const allowance = db.prepare('SELECT version,valid_until FROM local_planning_allowances WHERE owner_id=?').get(input.ownerId);
      if (reserved.allowance_version !== (allowance?.version ?? null) || (allowance && Number(allowance.valid_until) <= now)) return false;
    }
    return !this.planningContextChange(input, now) && input.goals.every(goal =>
      !input.authorizedGoalIds.includes(goal.id) || !!this.mandate(input, goal.id, now, goal.criteria.kind));
  }

  planningAllowance(ownerId: string) {
    return localPlanningAllowance(this.storage.db, ownerId, this.clock.now()) ?? null;
  }

  private finishPlanning(input: PlanningInput, rawResult: unknown, timedOut: boolean, hold?: PlanningHold): boolean {
    const db = this.storage.db;
    return this.storage.transaction(() => {
      const now = this.clock.now();
      const updated = db.prepare(`UPDATE wakeups SET claim_token=NULL,claim_expires_at=NULL,
          claim_due_at=NULL,claim_reasons=NULL,claim_generation=NULL
        WHERE owner_id=? AND project_id=? AND claim_token=? AND (? OR claim_expires_at>?)`)
        .run(input.ownerId, input.projectId, input.token, Number(timedOut), now).changes;
      if (!updated) return false;
      const stale = this.planningContextChange(input, now);
      if (stale) {
        this.recordEvent(input, 'planning.stale', input.token, { generation: input.generation,
          ...(stale === 'scope_changed' ? {} : { reason: stale }) }, now);
        if (stale !== 'scope_changed') this.wake(input, now, stale);
        return false;
      }
      this.scheduleMeasurements(input, now);
      const failure = this.planningFailure(input);
      if (input.planningDeferred || (failure && (failure.retryAt === null || failure.retryAt > now))) {
        if (failure?.retryAt != null) this.wake(input, failure.retryAt, 'planning_retry');
        return true;
      }
      if (hold) {
        this.recordEvent(input, 'planning.wait', input.token, { generation: input.generation, reason: hold.reason, dueAt: hold.retryAt ?? null }, now);
        if (hold.retryAt !== undefined) this.wake(input, hold.retryAt, 'local_planner_budget_reset');
        return true;
      }
      if (rawResult === undefined) {
        this.recordPlanningFailure(input, 'planning_error', now, timedOut);
        return false;
      }
      const parsed = planningResultSchema.safeParse(rawResult);
      if (!parsed.success) {
        this.recordPlanningFailure(input, 'invalid_plan', now);
        return false;
      }
      const plan = parsed.data;
      const goals = this.goals(input, now);
      if ('wait' in plan) {
        this.clearPlanningFailure(input);
        this.planningWait(input, plan.wait, goals, now);
        return true;
      }
      const goal = goals.find(item => item.id === plan.goalId);
      const fromSnapshot = input.goals.find(item => item.id === plan.goalId);
      if (!goal || goal.version !== fromSnapshot?.version || goal.commitmentId !== fromSnapshot.commitmentId
        || (goal.criteria.kind === 'dshText' && plan.instruction !== goal.criteria.prompt)) {
        this.recordPlanningFailure(input, 'invalid_plan', now);
        return false;
      }
      this.clearPlanningFailure(input);
      const mandate = this.mandate(input, goal.id, now, goal.criteria.kind);
      if (!mandate || Number(mandate.max_units) < plan.units) {
        this.planningWait(input, 'mandate_required', goals, now);
        return false;
      }
      if (!localProjectGrant(db, input, this.localNode(now), now).slots) {
        this.planningWait(input, 'local_node_grant_required', [], now);
        return false;
      }
      if (!this.hasBudget(input, plan.units)) {
        this.planningWait(input, 'budget_unavailable', goals, now);
        return false;
      }
      const criteria = goal.commitmentId
        ? goal.criteria.kind === 'dshText' ? { ...goal.criteria, commitmentId: goal.commitmentId }
          : { kind: 'fixtureCommitment' as const, expected: goal.criteria.expected, commitmentId: goal.commitmentId }
        : goal.criteria;
      const { planId, taskId } = this.enqueue(input, goal, plan, criteria, Number(mandate.version), now, input.token, input.generation);
      if (goal.commitmentId) {
        db.prepare('UPDATE commitment_windows SET task_id=? WHERE owner_id=? AND project_id=? AND commitment_id=?')
          .run(taskId, input.ownerId, input.projectId, goal.commitmentId);
      }
      const attach = db.prepare('INSERT INTO fixture_plan_observations VALUES (?,?,?,?,?)');
      for (const observation of input.observations) {
        attach.run(input.ownerId, input.projectId, planId, observation.sourceId, observation.eventId);
      }
      const attachMemory = db.prepare('INSERT INTO plan_memory_refs VALUES (?,?,?,?)');
      for (const memory of input.memories) attachMemory.run(input.ownerId, input.projectId, planId, memory.memoryId);
      return true;
    });
  }

  private planningContextChange(input: PlanningInput, now: number) {
    const project = this.project(input);
    const responsibility = this.responsibility(input);
    if (project?.state !== 'active' || project.version !== input.project.version
      || responsibility?.id !== input.responsibility.id || responsibility.employeeId !== input.responsibility.employeeId
      || responsibility.generation !== input.responsibility.generation) return 'scope_changed';
    const db = this.storage.db;
    const observations = planningObservations(db, input, now);
    if (observations.length !== input.observations.length || observations.some((observation, index) =>
      observation.sourceId !== input.observations[index].sourceId || observation.eventId !== input.observations[index].eventId)) {
      return 'observations_changed';
    }
    const memories = planningMemories(db, input, now);
    if (memories.length !== input.memories.length || memories.some((memory, index) => memory.memoryId !== input.memories[index].memoryId)) {
      return 'memories_changed';
    }
  }

  private enqueue(scope: Scope, goal: Pick<Goal, 'id' | 'version'>, plan: Plan, criteria: TaskCriterion,
    mandateVersion: number, now: number, correlationId: string, generation: number) {
    const { ownerId, projectId } = scope;
    const db = this.storage.db;
    const planId = randomUUID();
    const taskId = randomUUID();
    const dispatchId = randomUUID();
    db.prepare('INSERT INTO plans VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(planId, ownerId, projectId, goal.id, goal.version, generation, plan.justification, now);
    db.prepare(`INSERT INTO tasks
      (id, owner_id, project_id, plan_id, goal_id, goal_version, state, criteria, instruction, mandate_version,
       reserve_units, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)`)
      .run(taskId, ownerId, projectId, planId, goal.id, goal.version, JSON.stringify(criteria),
        plan.instruction, mandateVersion, plan.units, now, now);
    db.prepare(`INSERT INTO dispatches (id, owner_id, project_id, task_id, attempt, operation_id, state)
      VALUES (?, ?, ?, ?, 1, ?, 'queued')`).run(dispatchId, ownerId, projectId, taskId, randomUUID());
    db.prepare("INSERT INTO reservations VALUES (?, ?, ?, ?, NULL, 'held')")
      .run(dispatchId, ownerId, projectId, plan.units);
    this.recordEvent(scope, 'dispatch.queued', correlationId, {
      planId, taskId, dispatchId, units: plan.units, ...('commitmentId' in criteria ? { commitmentId: criteria.commitmentId } : {}),
    }, now);
    return { taskId, planId };
  }

  private planningFailure({ ownerId, projectId }: Scope): PlanningFailure | undefined {
    return this.storage.db.prepare(`SELECT failures, reason, retry_at AS retryAt FROM planning_failures
      WHERE owner_id=? AND project_id=?`).get(ownerId, projectId) as PlanningFailure | undefined;
  }

  private clearPlanningFailure({ ownerId, projectId }: Scope): number | bigint {
    return this.storage.db.prepare('DELETE FROM planning_failures WHERE owner_id=? AND project_id=?')
      .run(ownerId, projectId).changes;
  }

  private recordPlanningFailure(input: PlanningInput, reason: PlanningFailure['reason'], now: number, timedOut = false) {
    const failures = (this.planningFailure(input)?.failures ?? 0) + 1;
    const delay = planningRetryDelays[failures - 1];
    const retryAt = delay === undefined ? null : timeAfter(now, delay);
    this.storage.db.prepare(`INSERT INTO planning_failures VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(owner_id, project_id) DO UPDATE SET failures=excluded.failures,reason=excluded.reason,retry_at=excluded.retry_at`)
      .run(input.ownerId, input.projectId, failures, reason, retryAt);
    this.recordEvent(input, retryAt === null ? 'planning.parked' : 'planning.failed', input.token,
      { generation: input.generation, failures, reason, retryAt, ...(timedOut ? { cause: 'deadline' } : {}) }, now);
    if (retryAt !== null) this.wake(input, retryAt, 'planning_retry');
  }

  private planningWait(input: PlanningInput, reason: string, goals: Goal[], now: number) {
    const interval = goals.reduce((least, goal) => Math.min(least, goal.reviewIntervalMs), Infinity);
    const dueAt = Number.isFinite(interval) ? timeAfter(now, interval) : null;
    this.recordEvent(input, 'planning.wait', input.token, { generation: input.generation, reason, dueAt }, now);
    if (dueAt !== null) this.wake(input, dueAt, 'scheduled_review');
  }

  private mandate(scope: Scope, goalId: string, now: number, kind: FixtureTaskKind) {
    return this.storage.db.prepare(`SELECT max_units, version FROM mandates
      WHERE owner_id=? AND project_id=? AND goal_id=? AND action=? AND revoked_at IS NULL AND expires_at>?`)
      .get(scope.ownerId, scope.projectId, goalId, kind === 'dshText' ? dshTextAction : fixtureAction, now);
  }

  private portfolioLimit(ownerId: string): number | null {
    const row = this.storage.db.prepare('SELECT limit_units FROM portfolio_budget_accounts WHERE owner_id=?').get(ownerId);
    return row ? Number(row.limit_units) : null;
  }

  private hasBudget({ ownerId, projectId }: Scope, additional: number): boolean {
    const db = this.storage.db;
    const row = db.prepare('SELECT limit_units FROM budget_accounts WHERE owner_id=? AND project_id=?').get(ownerId, projectId);
    if (!row || budgetExposure(db, ownerId, projectId).committedUnits > Number(row.limit_units) - additional) return false;
    const limit = this.portfolioLimit(ownerId);
    return limit === null || budgetExposure(db, ownerId).committedUnits <= limit - additional;
  }

  private wakePortfolio(ownerId: string, now: number, reason: string, exceptProjectId: string | null = null) {
    const rows = this.storage.db.prepare(`SELECT id FROM projects
      WHERE owner_id=? AND state='active' AND id IS NOT ? ORDER BY id`).all(ownerId, exceptProjectId);
    for (const { id } of rows) this.wake({ ownerId, projectId: String(id) }, now, reason);
  }

  private wakePortfolioPeers({ ownerId, projectId }: Scope, now: number) {
    if (this.portfolioLimit(ownerId) !== null) this.wakePortfolio(ownerId, now, 'portfolio_budget_released', projectId);
  }

  private publication(scope: Scope, key: 'id' | 'task_id', value: string): PublicationRow | undefined {
    return this.storage.db.prepare(`SELECT p.*, r.digest AS revision_digest,x.experiment_id FROM publications p
      JOIN content_revisions r ON r.owner_id=p.owner_id AND r.project_id=p.project_id AND r.id=p.revision_id
      LEFT JOIN fixture_experiment_publications x ON x.owner_id=p.owner_id AND x.project_id=p.project_id AND x.publication_id=p.id
      WHERE p.owner_id=? AND p.project_id=? AND p.${key}=?`).get(scope.ownerId, scope.projectId, value) as
      PublicationRow | undefined;
  }

  private setPublicationState(scope: Scope, publicationId: string, state: PublicationRow['state']): void {
    this.storage.db.prepare('UPDATE publications SET state=? WHERE owner_id=? AND project_id=? AND id=?')
      .run(state, scope.ownerId, scope.projectId, publicationId);
  }

  private proposePublication(scope: Scope, data: Extract<OwnerCommand, { type: 'ProposeFixturePublication' }>['payload'], now: number) {
    if (this.publication(scope, 'id', data.publicationId)) return 'publication_already_exists';
    if (data.expiresAt <= now) return 'publication_intent_expired';
    const keys = new Set(data.windows.map(window => `${window.metricVersion}/${window.windowMs}`));
    if (keys.size !== data.windows.length || data.windows.some(window =>
      window.retryAfterMs < window.dueAfterMs || !Number.isSafeInteger(data.expiresAt + window.windowMs + window.retryAfterMs))) {
      return 'invalid_measurement_windows';
    }
    const goal = this.goals(scope).find(item => item.id === data.goalId);
    const responsibility = this.responsibility(scope);
    if (!goal || goal.achieved || !responsibility) return 'publication_goal_unavailable';
    const { ownerId, projectId } = scope;
    const db = this.storage.db;
    const experimentId = data.experimentId;
    const experiment = experimentId ? fixtureExperiment(db, scope, experimentId) : undefined;
    if (experimentId && (!experiment || experiment.stopped_at !== null || experiment.ends_at <= now
      || experiment.goal_id !== goal.id || experiment.goal_version !== goal.version
      || experiment.charter_revision !== responsibility.charterRevision)) return 'experiment_not_active';
    if (experiment && (!data.windows.some(window => window.windowMs === experiment.window_ms) || data.expiresAt > experiment.ends_at)) {
      return 'publication_experiment_scope_mismatch';
    }
    const revisionDigest = createHash('sha256').update(data.content).digest('hex');
    const old = db.prepare('SELECT digest FROM content_revisions WHERE owner_id=? AND project_id=? AND id=?')
      .get(ownerId, projectId, data.revisionId);
    if (old && old.digest !== revisionDigest) return 'content_revision_conflict';
    if (!old) db.prepare('INSERT INTO content_revisions VALUES (?, ?, ?, ?, ?, ?)')
      .run(ownerId, projectId, data.revisionId, data.content, revisionDigest, now);
    const digest = createHash('sha256').update(JSON.stringify({
      action: 'fixture.publish', ownerId, projectId, publicationId: data.publicationId,
      revisionId: data.revisionId, revisionDigest, channelId: data.channelId,
      goal: { id: goal.id, version: goal.version }, charterRevision: responsibility.charterRevision,
      expiresAt: data.expiresAt, windows: data.windows,
      ...(experiment ? { experiment: { id: experimentId, designDigest: experiment.design_digest } } : {}),
    })).digest('hex');
    db.prepare(`INSERT INTO publications (owner_id,project_id,id,goal_id,goal_version,revision_id,channel_id,
      charter_revision,digest,expires_at,windows,created_at,state) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'proposed')`)
      .run(ownerId, projectId, data.publicationId, goal.id, goal.version, data.revisionId, data.channelId,
        responsibility.charterRevision, digest, data.expiresAt, JSON.stringify(data.windows), now);
    if (experimentId) db.prepare('INSERT INTO fixture_experiment_publications VALUES (?,?,?,?)')
      .run(ownerId, projectId, data.publicationId, experimentId);
  }

  private approvePublication(scope: Scope, data: Extract<OwnerCommand, { type: 'ApproveFixturePublication' }>['payload'],
    commandId: string, now: number) {
    const publication = this.publication(scope, 'id', data.publicationId);
    if (publication?.experiment_id) {
      const db = this.storage.db;
      const experiment = fixtureExperiment(db, scope, publication.experiment_id);
      if (!experiment || experiment.stopped_at !== null || experiment.ends_at <= now) return 'experiment_not_active';
      if (experimentAdmittedCount(db, scope, publication.experiment_id) >= experiment.max_publications) return 'experiment_publication_limit';
    }
    if (!publication || publication.state !== 'proposed') return 'publication_not_approvable';
    if (publication.digest !== data.digest) return 'publication_digest_mismatch';
    if (publication.expires_at <= now) return 'publication_intent_expired';
    const goal = this.goals(scope).find(item => item.id === publication.goal_id);
    if (!goal || goal.achieved || goal.version !== publication.goal_version
      || this.responsibility(scope)?.charterRevision !== publication.charter_revision) return 'publication_intent_stale';
    if (!localProjectGrant(this.storage.db, scope, this.localNode(now), now).slots) return 'local_node_grant_required';
    if (!this.hasBudget(scope, fixturePublicationUnits)) return 'budget_unavailable';
    const { taskId } = this.enqueue(scope, goal,
      { goalId: goal.id, instruction: 'Publish to the simulated fixture channel',
        justification: 'Owner approved the fixture publication', units: fixturePublicationUnits },
      { kind: 'fixturePublication', channelId: publication.channel_id, revisionDigest: publication.revision_digest }, 0, now, commandId, 0);
    this.storage.db.prepare("UPDATE publications SET state='authorized', task_id=? WHERE owner_id=? AND project_id=? AND id=?")
      .run(taskId, scope.ownerId, scope.projectId, publication.id);
  }

  private confirmPublication(scope: Scope, publication: PublicationRow, receipt: PublicationReceipt, evaluationId: string, now: number) {
    const { ownerId, projectId } = scope;
    const db = this.storage.db;
    db.prepare('INSERT INTO publication_receipts VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(ownerId, projectId, publication.id, receipt.channelId, receipt.externalId, receipt.publishedAt, evaluationId);
    this.setPublicationState(scope, publication.id, 'published');
    const windows = JSON.parse(publication.windows) as MeasurementWindow[];
    for (const window of windows) {
      const commitmentId = randomUUID();
      const end = timeAfter(receipt.publishedAt, window.windowMs);
      db.prepare(`INSERT INTO commitments (owner_id,project_id,id,goal_id,goal_version,deliverable,due_at,created_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(ownerId, projectId, commitmentId, publication.goal_id, publication.goal_version,
        `Measure ${window.metricVersion} for ${publication.id}`, timeAfter(end, window.dueAfterMs), now);
      db.prepare(`INSERT INTO measurement_specs
        (owner_id,project_id,commitment_id,publication_id,metric_version,window_end,retry_deadline) VALUES (?,?,?,?,?,?,?)`)
        .run(ownerId, projectId, commitmentId, publication.id, window.metricVersion, end, timeAfter(end, window.retryAfterMs));
      this.wake(scope, Math.max(now, end), 'measurement_due');
    }
    this.recordEvent(scope, 'publication.confirmed', publication.id,
      { evaluationId, externalId: receipt.externalId, measurementCount: windows.length }, now);
  }

  private stopExperiment(scope: Scope, experimentId: string, reason: 'owner' | 'guardrail' | 'deadline', now: number,
    evidence?: object): boolean {
    const db = this.storage.db;
    const stopped = db.prepare(`UPDATE fixture_experiments SET stopped_at=?,stop_reason=?,stop_evidence=?
      WHERE owner_id=? AND project_id=? AND id=? AND stopped_at IS NULL`)
      .run(now, reason, evidence ? JSON.stringify(evidence) : null, scope.ownerId, scope.projectId, experimentId).changes;
    if (!stopped) return false;
    const publications = db.prepare(`SELECT p.id,p.state,p.task_id,d.id AS dispatchId FROM fixture_experiment_publications x
      JOIN publications p ON p.owner_id=x.owner_id AND p.project_id=x.project_id AND p.id=x.publication_id
      LEFT JOIN dispatches d ON d.task_id=p.task_id AND d.state IN ('queued','claimed')
      WHERE x.owner_id=? AND x.project_id=? AND x.experiment_id=? ORDER BY p.id`).all(scope.ownerId, scope.projectId, experimentId);
    const awaiting = [];
    for (const publication of publications) {
      if (publication.state === 'proposed') this.setPublicationState(scope, String(publication.id), 'cancelled');
      if (publication.state === 'authorized') {
        if (!publication.dispatchId) throw new Error('Authorized experiment publication is missing a pending dispatch');
        this.cancelQueued(scope, String(publication.dispatchId), String(publication.task_id), 'experiment_stopped', now);
      }
      if (publication.state === 'publishing' || publication.state === 'unknown') awaiting.push(publication.id);
    }
    this.recordEvent(scope, 'experiment.stopped', experimentId, { reason, evidence: evidence ?? null, awaiting }, now);
    this.wake(scope, now, 'experiment_stopped');
    return true;
  }

  private scheduleMeasurements(scope: Scope, now: number) {
    const db = this.storage.db;
    if (!localProjectGrant(db, scope, this.localNode(now), now).slots) return;
    for (const measurement of this.measurements(scope, null, now)) {
      if (!this.hasBudget(scope, 1)) break;
      if (!this.measurementAuthorized(scope, measurement, now)) continue;
      const { taskId } = this.enqueue(scope, { id: measurement.goalId, version: measurement.goalVersion },
        { goalId: measurement.goalId, instruction: 'Read the simulated channel receipt',
          justification: 'Measure the published fixture in the approved window', units: 1 },
        { kind: 'fixtureMeasurement', request: this.measurementRequest(measurement) }, 0, now, measurement.commitmentId, 0);
      db.prepare('UPDATE measurement_specs SET task_id=? WHERE owner_id=? AND project_id=? AND commitment_id=?')
        .run(taskId, scope.ownerId, scope.projectId, measurement.commitmentId);
    }
    const next = db.prepare(`SELECT min(m.window_end) AS next FROM measurement_specs m
      JOIN open_commitments c ON c.owner_id=m.owner_id AND c.project_id=m.project_id AND c.id=m.commitment_id
      WHERE m.owner_id=? AND m.project_id=? AND m.task_id IS NULL AND m.window_end>?`)
      .get(scope.ownerId, scope.projectId, now)?.next;
    if (typeof next === 'number') this.wake(scope, next, 'measurement_due');
  }

  private measurements(scope: Scope, taskId: string | null, now: number): MeasurementRow[] {
    return this.storage.db.prepare(`SELECT m.commitment_id AS commitmentId, c.goal_id AS goalId, c.goal_version AS goalVersion,
        p.charter_revision AS charterRevision, m.retry_deadline AS retryDeadline, r.channel_id AS channelId,
        cr.digest AS revisionDigest, r.external_id AS externalId, r.published_at AS publishedAt,
        m.metric_version AS metricVersion, m.window_end AS windowEnd
      FROM measurement_specs m
      JOIN commitments c ON c.owner_id=m.owner_id AND c.project_id=m.project_id AND c.id=m.commitment_id
      JOIN publications p ON p.owner_id=m.owner_id AND p.project_id=m.project_id AND p.id=m.publication_id
      JOIN publication_receipts r ON r.owner_id=p.owner_id AND r.project_id=p.project_id AND r.publication_id=p.id
      JOIN content_revisions cr ON cr.owner_id=p.owner_id AND cr.project_id=p.project_id AND cr.id=p.revision_id
      WHERE m.owner_id=? AND m.project_id=? AND p.state='published'
        AND (m.task_id=? OR (? IS NULL AND m.task_id IS NULL AND m.window_end<=? AND m.retry_deadline>=?
          AND EXISTS (SELECT 1 FROM open_commitments open WHERE open.owner_id=c.owner_id AND open.project_id=c.project_id AND open.id=c.id)))
      ORDER BY m.window_end, m.commitment_id`).all(scope.ownerId, scope.projectId, taskId, taskId, now, now) as unknown as MeasurementRow[];
  }

  private measurementRequest({ channelId, revisionDigest, externalId, publishedAt, windowEnd, metricVersion }: MeasurementRow): MeasurementRequest {
    return { channelId, revisionDigest, externalId, publishedAt, windowEnd, metricVersion };
  }

  private measurementAuthorized(scope: Scope, measurement: MeasurementRow, now: number): boolean {
    return measurement.windowEnd <= now && measurement.retryDeadline >= now
      && this.responsibility(scope)?.charterRevision === measurement.charterRevision
      && this.goals(scope).some(goal => goal.id === measurement.goalId && goal.version === measurement.goalVersion);
  }

  claimExecution(): Execution | undefined {
    const db = this.storage.db;
    return this.storage.transaction(() => {
      const now = this.clock.now();
      const expired = db.prepare(`SELECT owner_id AS ownerId,project_id AS projectId,id FROM fixture_experiments
        WHERE stopped_at IS NULL AND ends_at<=? ORDER BY ends_at,owner_id,project_id,id`).all(now) as unknown as (Scope & { id: string })[];
      for (const experiment of expired) this.stopExperiment(experiment, experiment.id, 'deadline', now);
      for (const reading of expiredGuardrailReadings(db, now)) {
        const { commitmentId, publicationId, retryDeadline } = reading;
        this.stopExperiment(reading, reading.experimentId, 'guardrail', now,
          { commitmentId, publicationId, retryDeadline, reading: { quality: 'unknown', reason: 'measurement_retry_expired' } });
      }
      const expiredDeployments = db.prepare(`SELECT d.owner_id AS ownerId,d.project_id AS projectId,d.id,d.task_id AS taskId
        FROM local_deployments x JOIN dispatches d ON d.task_id=x.task_id
        WHERE x.expires_at<=? AND d.state IN ('queued','claimed')`).all(now) as unknown as (Scope & { id: string; taskId: string })[];
      for (const expired of expiredDeployments) this.cancelQueued(expired, expired.id, expired.taskId, 'deployment_expired', now);
      const expiredLocalTasks = db.prepare(`SELECT d.owner_id AS ownerId,d.project_id AS projectId,d.id,d.task_id AS taskId
        FROM dispatches d JOIN tasks t ON t.id=d.task_id WHERE d.state IN ('queued','claimed')
        AND json_extract(t.criteria,'$.kind') IN ('workspaceSnapshot','codexText','claudeText') AND json_extract(t.criteria,'$.expiresAt')<=?`)
        .all(now) as unknown as (Scope & { id: string; taskId: string })[];
      for (const expired of expiredLocalTasks) this.cancelQueued(expired, expired.id, expired.taskId, 'authorization_expired', now);
      const expiredWork = db.prepare(`UPDATE work_requests SET expired_at=? WHERE expired_at IS NULL AND evaluation_id IS NULL
        AND cancelled_at IS NULL AND response IS NOT 'rejected' AND deadline<=?
        RETURNING owner_id AS ownerId,project_id AS projectId,id,task_id AS taskId`).all(now, now) as unknown as
        (Scope & { id: string; taskId: string | null })[];
      for (const request of expiredWork) {
        const dispatch = request.taskId && db.prepare("SELECT id FROM dispatches WHERE task_id=? AND state IN ('queued','claimed')").get(request.taskId);
        if (dispatch) this.cancelQueued(request, String(dispatch.id), request.taskId!, 'work_request_expired', now);
        this.recordEvent(request, 'work_request.expired', request.id, {}, now);
        this.wake(request, now, 'work_request_expired');
      }
      const offer = this.localNode(now);
      const removed = db.prepare(`SELECT DISTINCT d.owner_id AS ownerId,d.project_id AS projectId FROM dispatches d
        LEFT JOIN local_node_grants g ON g.owner_id=d.owner_id AND g.project_id=d.project_id
        WHERE d.state IN ('queued','claimed') AND (g.revoked_at IS NOT NULL OR g.expires_at<=?
          OR (? AND g.version IS NULL))`).all(now, Number(!!offer.requireProjectGrant)) as unknown as Scope[];
      for (const scope of removed) {
        if (allowsLocalProject(offer, scope)) this.cancelQueuedForGoal(scope, null, 'local_node_grant_unavailable', now);
      }
      this.expireExecutions(now);
      if (!isFreshLocalOffer(offer, now) || placedCapacity(db, offer.nodeId).used >= offer.slots) return;
      for (const request of eligibleWorkRequests(db, now)) {
        const criteria: TaskCriterion = request.dsh_prompt === null
          ? { kind: 'fixtureWorkRequest', requestId: request.id, expected: request.expected }
          : { kind: 'dshText', expected: request.expected, prompt: request.dsh_prompt, workRequestId: request.id };
        if (!acceptsLocalTask(offer, request, criteria.kind) || !localProjectGrant(db, request, offer, now).slots
          || !this.workRequestAuthority(request, now) || !this.hasBudget(request, request.max_units)) continue;
        const mandate = criteria.kind === 'dshText' ? dshRequestMandate(db, request, now)
          : this.mandate(request, request.goal_id, now, 'fixtureWorkRequest');
        if (!mandate || Number(mandate.max_units) < request.max_units) continue;
        const { taskId } = this.enqueue(request, { id: request.goal_id, version: request.goal_version }, {
          goalId: request.goal_id, instruction: request.dsh_prompt ?? request.expected,
          justification: 'Accepted and authorized work request', units: request.max_units,
        }, criteria, Number(mandate.version), now, request.id, 0);
        db.prepare('UPDATE work_requests SET task_id=? WHERE owner_id=? AND project_id=? AND id=?').run(taskId, request.ownerId, request.projectId, request.id);
        this.recordEvent(request, 'work_request.scheduled', request.id, { taskId }, now);
        break;
      }
      const queued = db.prepare(`SELECT d.*, t.goal_id, t.goal_version, t.plan_id, t.mandate_version, t.reserve_units, t.instruction,
        t.criteria,json_extract(t.criteria,'$.kind') AS task_kind,json_extract(t.criteria,'$.commitmentId') AS commitment_id
        FROM dispatches d JOIN tasks t ON t.id=d.task_id
        JOIN projects p ON p.owner_id=d.owner_id AND p.id=d.project_id
        JOIN reservations rsv ON rsv.dispatch_id=d.id AND rsv.state='held' AND rsv.amount=t.reserve_units
        WHERE d.state='queued' AND json_extract(t.criteria,'$.kind')<>'ideaExploration' AND p.state='active' AND NOT EXISTS (
          SELECT 1 FROM responsibility_transfers tr WHERE tr.owner_id=p.owner_id AND tr.project_id=p.id AND tr.state='pending'
        ) AND NOT EXISTS (
          SELECT 1 FROM dispatches r JOIN tasks busy ON busy.id=r.task_id
          LEFT JOIN local_placements occupied ON occupied.dispatch_id=r.id
          WHERE r.owner_id=d.owner_id AND r.project_id=d.project_id AND r.state='unknown'
            AND (occupied.state IS NULL OR (
              json_extract(busy.criteria,'$.kind')<>'dshText'
              AND (json_extract(busy.criteria,'$.kind') NOT IN ('codexText','claudeText') OR occupied.state<>'released')
            ))
        ) ORDER BY min(3, p.priority + max(0, (? - t.created_at)/?)) DESC, t.created_at, t.id`)
        .all(now, agingMs) as unknown as DispatchRow[];
      const busyModelKinds = new Set(queued.some(row => isModelText(row.task_kind)) ? db.prepare(`SELECT DISTINCT json_extract(t.criteria,'$.kind') AS kind
        FROM dispatches d JOIN tasks t ON t.id=d.task_id LEFT JOIN local_placements placement ON placement.dispatch_id=d.id
        WHERE json_extract(t.criteria,'$.kind') IN ('codexText','claudeText') AND (d.state IN ('claimed','running')
          OR (d.state='unknown' AND placement.state='release_pending'))`).all().map(row => row.kind) : []);
      for (const row of queued) {
        if ((this.blockedSharedUntil.get(row.id)?.at??0)>now) continue;
        const scope = { ownerId: row.owner_id, projectId: row.project_id };
        if (!acceptsLocalTask(offer, scope, row.task_kind)) continue;
        if (busyModelKinds.has(row.task_kind)) continue;
        if (!this.currentAuthority(scope, row, now)) {
          this.cancelQueued(scope, row.id, row.task_id, 'authorization_changed', now);
          continue;
        }
        const access = localProjectGrant(db, scope, offer, now);
        if (placedCapacity(db, offer.nodeId, scope).used >= access.slots) continue;
        if (!this.hasBudget(scope, 0)) continue;
        const epoch = row.lease_epoch + 1;
        const grantVersion = access.grant?.version ?? null;
        holdLocalPlacement(db, scope, row.id, offer, now, grantVersion);
        db.prepare(`UPDATE dispatches SET state='claimed', lease_epoch=?, lease_expires_at=?, lease_owner=?
          WHERE id=?`).run(epoch, timeAfter(now, isModelText(row.task_kind) ? modelTextLeaseMs : leaseMs), this.leaseOwner, row.id);
        const placement = { nodeId: offer.nodeId, capabilityVersion: offer.capabilityVersion };
        this.recordEvent(scope, 'dispatch.claimed', row.id, { epoch, ...placement, grantVersion }, now);
        const publication = this.publication(scope, 'task_id', row.task_id);
        const measurement = this.measurements(scope, row.task_id, now)[0];
        const deployment = row.task_kind === 'localDeployment' ? localDeployment(db, scope, 'task_id', row.task_id) : undefined;
        const criteria = JSON.parse(row.criteria) as TaskCriterion;
        return { ...scope, dispatchId: row.id, operationId: row.operation_id, epoch,
          leaseOwner: this.leaseOwner, placement, instruction: row.instruction,
          ...(row.task_kind === 'dshText' ? { dshText: true } : {}),
          ...(row.task_kind === 'codexText' ? { codexText: true } : {}),
          ...(row.task_kind === 'claudeText' ? { claudeText: true } : {}),
          ...('snapshot' in criteria && criteria.snapshot ? { modelSnapshot: criteria.snapshot } : {}),
          ...(publication ? { publication: { channelId: publication.channel_id, revisionDigest: publication.revision_digest } } : {}),
          ...(measurement ? { measurement: this.measurementRequest(measurement) } : {}),
          ...(deployment ? { deployment: deploymentRequest(deployment) } : {}),
          ...(criteria.kind === 'workspaceSnapshot' ? { workspaceSnapshot: criteria.request } : {}),
        };
      }
    });
  }

  authorizeExecution(execution: Execution, codexQuota?: CodexQuotaReading, snapshotDigest?: string): boolean {
    const db = this.storage.db;
    return this.storage.transaction(() => {
      const now = this.clock.now();
      const row = db.prepare(`SELECT d.*, t.goal_id, t.goal_version, t.plan_id, t.mandate_version, t.reserve_units, t.instruction,
        t.criteria,json_extract(t.criteria,'$.kind') AS task_kind,json_extract(t.criteria,'$.commitmentId') AS commitment_id
        FROM dispatches d JOIN tasks t ON t.id=d.task_id WHERE d.id=? AND d.owner_id=? AND d.project_id=?
        AND d.operation_id=? AND d.lease_epoch=? AND d.lease_owner=? AND d.lease_expires_at>? AND d.state='claimed'`)
        .get(execution.dispatchId, execution.ownerId, execution.projectId, execution.operationId,
          execution.epoch, execution.leaseOwner, now) as DispatchRow | undefined;
      if (!row || execution.leaseOwner !== this.leaseOwner || row.instruction !== execution.instruction) return false;
      if ((row.task_kind === 'dshText') !== (execution.dshText === true)) return false;
      if ((row.task_kind === 'codexText') !== (execution.codexText === true)
        || (row.task_kind === 'claudeText') !== (execution.claudeText === true)) return false;
      const placement = localPlacement(db, execution, row.id);
      if (placement?.state !== 'held' || placement.nodeId !== execution.placement.nodeId
        || placement.capabilityVersion !== execution.placement.capabilityVersion) return false;
      const publication = this.publication(execution, 'task_id', row.task_id);
      if (publication?.channel_id !== execution.publication?.channelId
        || publication?.revision_digest !== execution.publication?.revisionDigest) return false;
      const measurement = this.measurements(execution, row.task_id, now)[0];
      if (JSON.stringify(measurement && this.measurementRequest(measurement)) !== JSON.stringify(execution.measurement)) return false;
      const deployment = row.task_kind === 'localDeployment' ? localDeployment(db, execution, 'task_id', row.task_id) : undefined;
      if (deployment ? !matchesDeployment(execution.deployment, deploymentRequest(deployment)) : !!execution.deployment) return false;
      const criteria = JSON.parse(row.criteria) as TaskCriterion;
      const snapshot = criteria.kind === 'workspaceSnapshot' ? criteria.request : undefined;
      if (JSON.stringify(snapshot) !== JSON.stringify(execution.workspaceSnapshot)) return false;
      const attachment = 'snapshot' in criteria ? criteria.snapshot : undefined;
      if (JSON.stringify(attachment) !== JSON.stringify(execution.modelSnapshot)) return false;
      if (attachment && attachment.evidenceDigest !== snapshotDigest) {
        this.cancelQueued(execution, row.id, row.task_id, row.task_kind === 'claudeText' ? 'claude_snapshot_unavailable' : 'codex_snapshot_unavailable', now);
        return false;
      }
      if (!this.currentAuthority(execution, row, now)) {
        this.cancelQueued(execution, row.id, row.task_id, 'authorization_changed', now);
        return false;
      }
      const offer = this.localNode(now);
      const access = localProjectGrant(db, execution, offer, now);
      if (!access.slots) {
        this.cancelQueued(execution, row.id, row.task_id, 'local_node_grant_unavailable', now);
        return false;
      }
      if (this.project(execution)?.state !== 'active' || !this.hasBudget(execution, 0)
        || !isFreshLocalOffer(offer, now) || !acceptsLocalTask(offer, execution, row.task_kind)
        || offer.nodeId !== placement.nodeId || offer.capabilityVersion !== placement.capabilityVersion
        || placement.grantVersion !== (access.grant?.version ?? null)
        || placedCapacity(db, offer.nodeId, execution).used > access.slots
        || placedCapacity(db, offer.nodeId).used > offer.slots) {
        this.releaseClaim(execution, row.id, now);
        return false;
      }
      const reservation = db.prepare("SELECT 1 FROM reservations WHERE dispatch_id=? AND state='held' AND amount=?")
        .get(row.id, row.reserve_units);
      if (!reservation) throw new Error('Claimed execution has no matching reservation');
      if (row.task_kind === 'codexText') {
        const quota = assessCodexQuota(codexQuota, now);
        this.recordEvent(execution, 'codex.quota_checked', row.id, { ...quota, ceilingPercent: codexQuotaCeiling }, now);
        if (quota.status !== 'available') {
          this.cancelQueued(execution, row.id, row.task_id, `codex_quota_${quota.status}`, now);
          return false;
        }
      }
      if (isModelText(row.task_kind)||row.task_kind==='dshText') {
        const backend=row.task_kind.replace(/Text$/,'');
        const admitted=beginExecution(db,{ownerId:execution.ownerId,domain:'engineering',taskId:'goal-task:'+row.task_id,
          operationId:execution.operationId,lane:'legacy',inputVersion:`${row.goal_version}:${row.mandate_version}:${snapshotDigest??''}`,
          resources:[],provider:{key:backend,limit:2},parallelLimit:offer.slots,costRef:'dispatch:'+row.id,now});
        if(admitted.status!=='committed') {
          const reason=admitted.status==='blocked'?admitted.reason:'execution_already_registered',prior=this.blockedSharedUntil.get(row.id);
          this.blockedSharedUntil.set(row.id,{at:now+1000,reason});
          if(this.blockedSharedUntil.size>2000)this.blockedSharedUntil.delete(this.blockedSharedUntil.keys().next().value!);
          this.releaseClaim(execution,row.id,now);
          if(!prior || prior.reason!==reason)this.recordEvent(execution,'dispatch.shared_admission_wait',row.id,{reason},now);
          return false;
        }
        this.blockedSharedUntil.delete(row.id);
      }
      db.prepare("UPDATE dispatches SET state='running', launch_committed_at=? WHERE id=?").run(now, row.id);
      db.prepare("UPDATE tasks SET state='running', updated_at=? WHERE id=?").run(now, row.task_id);
      if (publication) this.setPublicationState(execution, publication.id, 'publishing');
      this.recordEvent(execution, 'dispatch.launch_committed', row.id,
        { operationId: row.operation_id, epoch: row.lease_epoch, ...(attachment ? { snapshot: attachment } : {}) }, now);
      return true;
    });
  }

  private currentAuthority(scope: Scope, row: DispatchRow, now: number): boolean {
    const goal = this.storage.db.prepare('SELECT version FROM goals WHERE owner_id=? AND project_id=? AND id=?')
      .get(scope.ownerId, scope.projectId, row.goal_id);
    if (goal?.version !== row.goal_version) return false;
    if (!planObservationsCurrent(this.storage.db, scope, row.plan_id, now)) return false;
    if (!planMemoryRefsCurrent(this.storage.db, scope, row.plan_id, now)) return false;
    if (row.commitment_id && !this.storage.db.prepare(`SELECT 1 FROM commitment_windows
      WHERE owner_id=? AND project_id=? AND goal_id=? AND goal_version=? AND commitment_id=? AND task_id=? AND window_start<=? AND window_end>?`)
      .get(scope.ownerId, scope.projectId, row.goal_id, row.goal_version, row.commitment_id, row.task_id, now, now)) return false;
    const publication = this.publication(scope, 'task_id', row.task_id);
    if (publication) {
      if (publication.experiment_id) {
        const experiment = fixtureExperiment(this.storage.db, scope, publication.experiment_id);
        if (!experiment || experiment.stopped_at !== null || experiment.ends_at <= now) return false;
      }
      return publication.state === 'authorized' && publication.expires_at > now
        && this.responsibility(scope)?.charterRevision === publication.charter_revision;
    }
    if (this.taskHasDisposedCommitment(scope, row.task_id)) return false;
    if (row.task_kind === 'workspaceSnapshot') {
      const criteria = JSON.parse(row.criteria) as Extract<TaskCriterion, { kind: 'workspaceSnapshot' }>;
      return criteria.expiresAt > now && this.responsibility(scope)?.charterRevision === criteria.charterRevision
        && snapshotRepository(this.workspace, scope.ownerId, this.project(scope)?.workspace ?? '') === criteria.request.repository;
    }
    if (isModelText(row.task_kind)) {
      const criteria = JSON.parse(row.criteria) as Extract<TaskCriterion, { expectedSha256: string }>;
      return criteria.expiresAt > now && this.responsibility(scope)?.charterRevision === criteria.charterRevision;
    }
    if (row.task_kind === 'localDeployment') {
      const deployment = localDeployment(this.storage.db, scope, 'task_id', row.task_id);
      return !!deployment && deployment.expires_at > now && deployment.current_deployment_id === deployment.previous_deployment_id
        && this.deploymentProbeAvailable(scope, deployment) && this.responsibility(scope)?.charterRevision === deployment.charter_revision;
    }
    if (row.task_kind === 'fixtureWorkRequest' || row.task_kind === 'dshText') {
      const request = taskWorkRequest(this.storage.db, scope, row.task_id);
      if (request && !this.workRequestAuthority(request, now)) return false;
      if (!request && row.task_kind === 'fixtureWorkRequest') return false;
      if (request && row.task_kind === 'dshText') return this.dshRequestIsCurrent(request, row.mandate_version, now);
    }
    const measurement = this.measurements(scope, row.task_id, now)[0];
    if (measurement) return this.measurementAuthorized(scope, measurement, now);
    const mandate = this.mandate(scope, row.goal_id, now, row.task_kind);
    return mandate?.version === row.mandate_version && Number(mandate.max_units) >= row.reserve_units;
  }

  private workRequestAuthority(request: WorkRequestRow, now: number) {
    if (request.response !== 'accepted' || request.cancelled_at !== null || request.deadline <= now) return false;
    const responsibility = this.responsibility(request);
    return responsibility?.charterRevision === request.charter_revision && responsibility.generation === request.responsibility_generation
      && this.goals(request).some(goal => goal.id === request.goal_id && goal.version === request.goal_version && !goal.achieved);
  }

  respondWorkRequest(ownerId: string, requestId: string, token: string, response: 'accepted' | 'rejected'): boolean {
    return this.storage.transaction(() => {
      const now = this.clock.now();
      const scope = respondToWorkRequest(this.storage.db, ownerId, requestId, token, response, now);
      if (!scope) return false;
      this.recordEvent(scope, 'work_request.responded', requestId, { response }, now);
      this.wake(scope, now, 'work_request_responded');
      return true;
    });
  }

  transferWorkRequest(ownerId: string, raw: unknown) {
    return transferWorkRequest(this.storage.db,ownerId,raw,this.clock.now());
  }

  private releaseClaim(scope: Scope, dispatchId: string, now: number) {
    this.storage.db.prepare("UPDATE dispatches SET state='queued', lease_expires_at=NULL, lease_owner=NULL WHERE id=?")
      .run(dispatchId);
    setLocalPlacementState(this.storage.db, scope, dispatchId, 'released', now);
    this.recordEvent(scope, 'dispatch.claim_released', dispatchId, {}, now);
  }

  private cancelQueued(scope: Scope, dispatchId: string, taskId: string, reason: string, now: number) {
    const db = this.storage.db;
    db.prepare("UPDATE dispatches SET state='cancelled', lease_expires_at=NULL, lease_owner=NULL WHERE id=?").run(dispatchId);
    const released = db.prepare("UPDATE reservations SET state='released', used=0 WHERE dispatch_id=? AND state='held'")
      .run(dispatchId).changes;
    db.prepare("UPDATE tasks SET state='cancelled', updated_at=? WHERE id=?").run(now, taskId);
    db.prepare('UPDATE commitment_windows SET task_id=NULL WHERE owner_id=? AND project_id=? AND task_id=?')
      .run(scope.ownerId, scope.projectId, taskId);
    db.prepare('UPDATE measurement_specs SET task_id=NULL WHERE owner_id=? AND project_id=? AND task_id=?')
      .run(scope.ownerId, scope.projectId, taskId);
    setLocalPlacementState(db, scope, dispatchId, 'released', now);
    const publication = this.publication(scope, 'task_id', taskId);
    if (publication) this.setPublicationState(scope, publication.id, 'cancelled');
    this.recordEvent(scope, 'dispatch.cancelled', dispatchId, { reason }, now);
    this.wake(scope, now, 'dispatch_cancelled');
    if (released) this.wakePortfolioPeers(scope, now);
  }

  private cancelQueuedForGoal(scope: Scope, goalId: string | null, reason: string, now: number, mandateOnly = false) {
    const rows = this.storage.db.prepare(`SELECT d.id AS dispatchId, t.id AS taskId FROM tasks t
      JOIN dispatches d ON d.task_id=t.id WHERE t.owner_id=? AND t.project_id=? AND (? IS NULL OR t.goal_id=?)
        AND d.state IN ('queued','claimed') AND (?=0 OR (json_extract(t.criteria,'$.kind') IN ('fixtureValue','fixtureCommitment','dshText','fixtureWorkRequest')
          AND json_extract(t.criteria,'$.workRequestId') IS NULL))`)
      .all(scope.ownerId, scope.projectId, goalId, goalId, Number(mandateOnly)) as unknown as { dispatchId: string; taskId: string }[];
    for (const row of rows) this.cancelQueued(scope, row.dispatchId, row.taskId, reason, now);
  }

  private expireExecutions(now: number): void {
    const rows = this.storage.db.prepare(`SELECT id, owner_id, project_id, task_id, state FROM dispatches
      WHERE state IN ('claimed','running') AND lease_expires_at<=?`).all(now);
    for (const row of rows) {
      const scope = { ownerId: String(row.owner_id), projectId: String(row.project_id) };
      if (row.state === 'claimed') this.releaseClaim(scope, String(row.id), now);
      else this.markUnknown(scope, String(row.id), String(row.task_id), now);
    }
  }

  recover(): void {
    const db = this.storage.db;
    this.storage.transaction(() => {
      const now = this.clock.now();
      db.prepare('UPDATE wakeups SET claim_expires_at=? WHERE claim_token IS NOT NULL').run(now);
      db.exec('UPDATE github_release_sources SET claim_token=NULL,claim_expires_at=NULL WHERE claim_token IS NOT NULL');
      db.exec('UPDATE wechat_read_backfills SET claim_token=NULL,claim_expires_at=NULL WHERE claim_token IS NOT NULL');
      db.prepare("UPDATE dispatches SET lease_expires_at=? WHERE state IN ('claimed','running')").run(now);
      this.expireExecutions(now);
    });
  }

  pendingDshCompletions(ownerId: string) {
    const rows = this.storage.db.prepare(`SELECT d.owner_id AS ownerId,d.project_id AS projectId,d.id AS dispatchId,
      d.operation_id AS operationId,d.lease_epoch AS epoch,d.lease_owner AS leaseOwner,d.dsh_session_id AS sessionId,
      t.instruction,p.node_id AS nodeId,p.capability_version AS capabilityVersion
      FROM dispatches d JOIN tasks t ON t.id=d.task_id JOIN local_placements p ON p.dispatch_id=d.id
      WHERE d.owner_id=? AND d.state='running' AND d.lease_expires_at>? AND d.stop_requested_at IS NULL
        AND d.dsh_session_id IS NOT NULL AND json_extract(t.criteria,'$.kind')='dshText' AND p.state='held'`)
      .all(ownerId, this.clock.now()) as unknown as
      (Omit<Execution, 'placement' | 'dshText'> & Execution['placement'] & { sessionId: string })[];
    return rows.map(({ nodeId, capabilityVersion, sessionId, ...row }) => ({
      sessionId, execution: { ...row, placement: { nodeId, capabilityVersion }, dshText: true as const },
    }));
  }

  pendingModelTextCompletions(ownerId: string): VerificationInput[] {
    const rows = this.storage.db.prepare(`SELECT t.id AS taskId,t.owner_id AS ownerId,t.project_id AS projectId,t.criteria,
      d.id AS dispatchId,d.operation_id AS artifactRef FROM tasks t JOIN dispatches d ON d.task_id=t.id
      WHERE d.owner_id=? AND d.state='running' AND d.launch_committed_at IS NOT NULL AND t.state='running'
      AND json_extract(t.criteria,'$.kind') IN ('codexText','claudeText') ORDER BY d.id`).all(ownerId) as unknown as
      (Omit<VerificationInput, 'criteria'> & { criteria: string })[];
    return rows.map(row => ({ ...row, criteria: JSON.parse(row.criteria) }));
  }

  submitRecoveredModelTextCompletion(input: VerificationInput, result: VerificationResult): boolean {
    if (!isModelText(input.criteria.kind) || !result.modelUsage || !/^[a-f0-9]{64}$/.test(result.evidenceHash ?? '')) return false;
    const db = this.storage.db;
    return this.storage.transaction(() => {
      const row = db.prepare(`SELECT 1 FROM dispatches d JOIN tasks t ON t.id=d.task_id
        JOIN reservations r ON r.dispatch_id=d.id AND r.state='held' AND r.amount=1
        JOIN local_placements pl ON pl.dispatch_id=d.id AND pl.state='held'
        WHERE d.id=? AND d.owner_id=? AND d.project_id=? AND d.operation_id=? AND t.id=? AND t.criteria=?
          AND d.state='running' AND d.launch_committed_at IS NOT NULL AND t.state='running'`)
        .get(input.dispatchId, input.ownerId, input.projectId, input.artifactRef, input.taskId, JSON.stringify(input.criteria));
      if (!row) return false;
      const now = this.clock.now();
      if (executionAttempt(db,input.ownerId,input.artifactRef)) {
        const receipt=recordExecution(db,input.ownerId,input.artifactRef,{kind:'completed',evidenceRef:result.evidenceHash!,now});
        if (receipt.status==='blocked') return false;
        if(!receipt.mayAdopt) { this.markUnknown(input,input.dispatchId,input.taskId,now,true); return true; }
      }
      db.prepare("UPDATE dispatches SET state='succeeded',artifact_ref=?,lease_expires_at=NULL,lease_owner=NULL WHERE id=?")
        .run(input.artifactRef, input.dispatchId);
      db.prepare("UPDATE tasks SET state='verifying',updated_at=? WHERE id=?").run(now, input.taskId);
      db.prepare("UPDATE reservations SET state='settled',used=1 WHERE dispatch_id=?").run(input.dispatchId);
      setLocalPlacementState(db, input, input.dispatchId, 'released', now);
      this.recordModelTextEvaluation(input, result, now);
      this.recordEvent(input, input.criteria.kind === 'codexText' ? 'codex.completion_recovered' : 'claude.completion_recovered', input.dispatchId,
        { operationId: input.artifactRef, evidenceDigest: result.evidenceHash }, now);
      return true;
    });
  }

  private markUnknown(scope: Scope, dispatchId: string, taskId: string, now: number, localStopped = false): void {
    const db = this.storage.db;
    const prior=db.prepare('SELECT operation_id FROM dispatches WHERE owner_id=? AND project_id=? AND id=?')
      .get(scope.ownerId,scope.projectId,dispatchId);
    if (prior && executionAttempt(db,scope.ownerId,String(prior.operation_id)))
      recordExecution(db,scope.ownerId,String(prior.operation_id),{kind:localStopped?'stopped':'unknown',
        evidenceRef:localStopped?'local_worker_exit_confirmed':'domain_has_no_terminal_receipt',now});
    db.prepare("UPDATE dispatches SET state='unknown', lease_expires_at=NULL, lease_owner=NULL WHERE id=?").run(dispatchId);
    db.prepare("UPDATE reservations SET state='pending_reconciliation' WHERE dispatch_id=?").run(dispatchId);
    db.prepare("UPDATE tasks SET state='unknown', updated_at=? WHERE id=?").run(now, taskId);
    setLocalPlacementState(db, scope, dispatchId, localStopped ? 'released' : 'release_pending', now);
    const publication = this.publication(scope, 'task_id', taskId);
    if (publication) this.queuePublicationReconciliation(scope, publication.id, dispatchId, now);
    if (localDeployment(db, scope, 'task_id', taskId)) db.prepare('INSERT INTO local_deployment_checks VALUES (?,1,NULL)').run(dispatchId);
    this.recordEvent(scope, 'dispatch.unknown', dispatchId, { localStopped }, now);
    this.wake(scope, now, 'execution_unknown');
  }

  private queuePublicationReconciliation(scope: Scope, publicationId: string, dispatchId: string, now: number) {
    this.setPublicationState(scope, publicationId, 'unknown');
    this.storage.db.prepare(`INSERT INTO fixture_publication_reconciliation
      (dispatch_id,owner_id,project_id,due_at) VALUES (?,?,?,?)`).run(dispatchId, scope.ownerId, scope.projectId, now);
  }

  recordDshSession(execution: Execution, sessionId: string): boolean {
    if (!execution.dshText || !/^session-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sessionId)) return false;
    return this.storage.transaction(() => {
      const db = this.storage.db;
      const now = this.clock.now();
      const row = db.prepare(`SELECT d.dsh_session_id,t.id AS taskId,t.goal_id,t.mandate_version,t.reserve_units FROM dispatches d JOIN tasks t ON t.id=d.task_id
        WHERE d.id=? AND d.owner_id=? AND d.project_id=? AND d.operation_id=? AND d.lease_epoch=?
          AND d.lease_owner=? AND d.lease_expires_at>? AND d.state='running' AND d.stop_requested_at IS NULL
          AND json_extract(t.criteria,'$.kind')='dshText'`)
        .get(execution.dispatchId, execution.ownerId, execution.projectId, execution.operationId, execution.epoch,
          execution.leaseOwner, now);
      if (!row || !this.dshNodeGrantIsCurrent(execution, now) || !this.dshMandateIsCurrent(execution, String(row.taskId), {
        goal_id: String(row.goal_id), mandate_version: Number(row.mandate_version), reserve_units: Number(row.reserve_units),
      }, now)) return false;
      if (row.dsh_session_id !== null) return row.dsh_session_id === sessionId;
      if (executionAttempt(db,execution.ownerId,execution.operationId))
        recordExecution(db,execution.ownerId,execution.operationId,{kind:'running',evidenceRef:sessionId,now});
      db.prepare('UPDATE dispatches SET dsh_session_id=? WHERE id=?').run(sessionId, execution.dispatchId);
      this.recordEvent(execution, 'dispatch.dsh_session_opened', execution.dispatchId, { sessionId }, now);
      return true;
    });
  }

  dshExecutionMayContinue(execution: Execution): boolean {
    const now = this.clock.now();
    const row = this.storage.db.prepare(`SELECT t.id AS taskId,t.goal_id,t.mandate_version,t.reserve_units FROM dispatches d
      JOIN tasks t ON t.id=d.task_id
      WHERE d.id=? AND d.owner_id=? AND d.project_id=? AND d.operation_id=? AND d.lease_epoch=? AND d.lease_owner=?
        AND d.lease_expires_at>? AND d.state='running' AND d.stop_requested_at IS NULL`)
      .get(execution.dispatchId, execution.ownerId, execution.projectId, execution.operationId,
        execution.epoch, execution.leaseOwner, now) as (Pick<DispatchRow, 'goal_id' | 'mandate_version' | 'reserve_units'> & { taskId: string }) | undefined;
    return !!row && this.dshMandateIsCurrent(execution, row.taskId, row, now) && this.dshNodeGrantIsCurrent(execution, now);
  }

  modelTextExecutionMayContinue(execution: Execution): boolean {
    const kind = execution.codexText ? 'codexText' : 'claudeText';
    const now = this.clock.now();
    const db = this.storage.db;
    const row = db.prepare(`SELECT d.*,t.goal_id,t.goal_version,t.plan_id,t.mandate_version,t.reserve_units,t.instruction,t.criteria,
      ? AS task_kind,NULL AS commitment_id FROM dispatches d JOIN tasks t ON t.id=d.task_id
      WHERE d.id=? AND d.owner_id=? AND d.project_id=? AND d.operation_id=? AND d.lease_epoch=? AND d.lease_owner=?
      AND d.lease_expires_at>? AND d.state='running' AND json_extract(t.criteria,'$.kind')=?
      AND NOT EXISTS (SELECT 1 FROM responsibility_transfers x WHERE x.owner_id=d.owner_id AND x.project_id=d.project_id AND x.state='pending')`)
      .get(kind, execution.dispatchId, execution.ownerId, execution.projectId, execution.operationId, execution.epoch, execution.leaseOwner, now, kind) as DispatchRow | undefined;
    if (!row || this.project(execution)?.state !== 'active' || !this.currentAuthority(execution, row, now)) return false;
    const offer = this.localNode(now);
    const placement = localPlacement(db, execution, row.id);
    const access = localProjectGrant(db, execution, offer, now);
    return isFreshLocalOffer(offer, now) && acceptsLocalTask(offer, execution, kind) && access.slots > 0
      && placement?.state === 'held' && placement.capabilityVersion === offer.capabilityVersion
      && placement.grantVersion === (access.grant?.version ?? null) && this.hasBudget(execution, 0);
  }

  private dshNodeGrantIsCurrent(execution: Execution, now: number): boolean {
    const db = this.storage.db;
    const offer = this.localNode(now);
    if (!isFreshLocalOffer(offer, now) || !acceptsLocalTask(offer, execution, 'dshText')) return false;
    const placement = localPlacement(db, execution, execution.dispatchId);
    const access = localProjectGrant(db, execution, offer, now);
    return access.slots > 0 && placement?.state === 'held' && placement.grantVersion === (access.grant?.version ?? null);
  }

  private dshRequestIsCurrent(request: WorkRequestRow, version: number, now: number) {
    return request.dsh_prompt !== null && this.workRequestAuthority(request, now)
      && dshRequestMandate(this.storage.db, request, now)?.version === version;
  }

  private dshMandateIsCurrent(scope: Scope, taskId: string, row: Pick<DispatchRow, 'goal_id' | 'mandate_version' | 'reserve_units'>, now: number) {
    const request = taskWorkRequest(this.storage.db, scope, taskId);
    if (request) return request.max_units === row.reserve_units && this.dshRequestIsCurrent(request, row.mandate_version, now);
    const mandate = this.mandate(scope, row.goal_id, now, 'dshText');
    return mandate?.version === row.mandate_version && Number(mandate.max_units) >= row.reserve_units;
  }

  private requestDshStops(scope: Scope, goalId: string | null, reason: string, now: number, taskId: string | null = null) {
    for (const row of this.storage.db.prepare(`UPDATE dispatches SET stop_requested_at=?
      WHERE owner_id=? AND project_id=? AND state='running' AND stop_requested_at IS NULL
        AND task_id IN (SELECT id FROM tasks WHERE owner_id=? AND project_id=? AND (? IS NULL OR goal_id=?)
          AND (? IS NULL OR id=?) AND json_extract(criteria,'$.kind')='dshText'
          AND (? IS NULL OR json_extract(criteria,'$.workRequestId') IS NULL))
      RETURNING id`).all(now, scope.ownerId, scope.projectId, scope.ownerId, scope.projectId, goalId, goalId, taskId, taskId, goalId)) {
      this.recordEvent(scope, 'dispatch.stop_requested', String(row.id), { reason }, now);
    }
  }

  submitExecution(execution: Execution, result: ExecutionResult): boolean {
    const db = this.storage.db;
    return this.storage.transaction(() => {
      const now = this.clock.now();
      const row = db.prepare(`SELECT d.task_id AS taskId,d.dsh_session_id,d.stop_requested_at,
          t.goal_id,t.mandate_version,t.reserve_units,json_extract(t.criteria,'$.kind') AS kind
        FROM dispatches d JOIN tasks t ON t.id=d.task_id
        WHERE d.id=? AND d.owner_id=? AND d.project_id=?
        AND d.operation_id=? AND d.lease_epoch=? AND d.lease_owner=? AND d.lease_expires_at>? AND d.state='running'`)
        .get(execution.dispatchId, execution.ownerId, execution.projectId, execution.operationId,
          execution.epoch, execution.leaseOwner, now);
      if (!row) return false;
      if ((row.kind === 'dshText') !== (execution.dshText === true)) return false;
      if ((row.kind === 'codexText') !== (execution.codexText === true)
        || (row.kind === 'claudeText') !== (execution.claudeText === true)) return false;
      const placement = localPlacement(db, execution, execution.dispatchId);
      if (placement?.state !== 'held' || placement.nodeId !== execution.placement.nodeId
        || placement.capabilityVersion !== execution.placement.capabilityVersion) return false;
      const taskId = String(row.taskId);
      if (row.stop_requested_at !== null || (isModelText(row.kind) && !this.modelTextExecutionMayContinue(execution))
        || (execution.dshText && (!this.dshNodeGrantIsCurrent(execution, now)
        || !this.dshMandateIsCurrent(execution, taskId, {
          goal_id: String(row.goal_id), mandate_version: Number(row.mandate_version), reserve_units: Number(row.reserve_units),
        }, now)))) {
        revokeExecution(db,execution.ownerId,execution.operationId,now);
        this.markUnknown(execution, execution.dispatchId, taskId, now,
          result.state === 'succeeded' || (result.state === 'unknown' && result.localStopped === true));
        return true;
      }
      if (result.state === 'snapshot_rejected') {
        if (row.kind !== 'workspaceSnapshot') return false;
        db.prepare("UPDATE dispatches SET state='failed',lease_expires_at=NULL,lease_owner=NULL WHERE id=?").run(execution.dispatchId);
        db.prepare("UPDATE tasks SET state='failed',updated_at=? WHERE id=?").run(now, taskId);
        db.prepare("UPDATE reservations SET state='settled',used=1 WHERE dispatch_id=?").run(execution.dispatchId);
        setLocalPlacementState(db, execution, execution.dispatchId, 'released', now);
        this.recordEvent(execution, 'workspace.snapshot_rejected', taskId, {}, now);
        this.wake(execution, now, 'snapshot_rejected');
        return true;
      }
      if (result.state === 'unknown' || (execution.dshText && !row.dsh_session_id) || result.artifactRef !== execution.operationId
        || !Number.isSafeInteger(result.used) || result.used < 0 || (isModelText(row.kind) && result.used !== 1)) {
        this.markUnknown(execution, execution.dispatchId, taskId, now, result.state === 'unknown' && result.localStopped === true);
        return true;
      }
      if (executionAttempt(db,execution.ownerId,execution.operationId)) {
        const receipt=recordExecution(db,execution.ownerId,execution.operationId,{kind:'completed',evidenceRef:result.artifactRef,now});
        if (receipt.status==='blocked') return false;
        if(!receipt.mayAdopt) { this.markUnknown(execution,execution.dispatchId,taskId,now,true); return true; }
      }
      db.prepare(`UPDATE dispatches SET state='succeeded', lease_expires_at=NULL, lease_owner=NULL, artifact_ref=? WHERE id=?`)
        .run(result.artifactRef, execution.dispatchId);
      db.prepare("UPDATE reservations SET state='settled', used=? WHERE dispatch_id=?").run(result.used, execution.dispatchId);
      db.prepare("UPDATE tasks SET state='verifying', updated_at=? WHERE id=?").run(now, taskId);
      setLocalPlacementState(db, execution, execution.dispatchId, 'released', now);
      this.recordEvent(execution, 'dispatch.succeeded', execution.dispatchId, { used: result.used }, now);
      if (result.used < Number(row.reserve_units)) this.wakePortfolioPeers(execution, now);
      return true;
    });
  }

  nextVerification(): VerificationInput | undefined {
    const row = this.storage.db.prepare(`SELECT t.id AS taskId, t.owner_id AS ownerId, t.project_id AS projectId,
      t.criteria, d.id AS dispatchId, d.artifact_ref AS artifactRef
      FROM tasks t JOIN dispatches d ON d.task_id=t.id
      WHERE t.state='verifying' AND d.state='succeeded' AND json_extract(t.criteria,'$.kind')<>'ideaExploration' ORDER BY t.updated_at, t.id LIMIT 1`)
      .get() as (Omit<VerificationInput, 'criteria'> & { criteria: string }) | undefined;
    return row ? { ...row, criteria: JSON.parse(row.criteria) } : undefined;
  }

  nextPublicationReconciliation(): PublicationReconciliation | undefined {
    const row = this.storage.db.prepare(`SELECT d.task_id AS taskId, d.owner_id AS ownerId, d.project_id AS projectId,
        t.criteria, d.id AS dispatchId, d.operation_id AS artifactRef, q.checks, q.due_at AS checkDueAt
      FROM fixture_publication_reconciliation q
      JOIN dispatches d ON d.id=q.dispatch_id
      JOIN tasks t ON t.id=d.task_id
      JOIN publications p ON p.task_id=t.id
      WHERE q.due_at<=? AND d.state IN ('unknown','succeeded') AND p.state='unknown' AND t.state='unknown'
      ORDER BY q.due_at, d.id LIMIT 1`).get(this.clock.now()) as
      (Omit<PublicationReconciliation, 'criteria'> & { criteria: string }) | undefined;
    return row ? { ...row, criteria: JSON.parse(row.criteria) } : undefined;
  }

  nextLocalDeploymentCheck(): VerificationInput | undefined {
    const row = this.storage.db.prepare(`SELECT t.id AS taskId,t.owner_id AS ownerId,t.project_id AS projectId,
        t.criteria,d.id AS dispatchId,d.operation_id AS artifactRef
      FROM local_deployment_checks q JOIN dispatches d ON d.id=q.dispatch_id JOIN tasks t ON t.id=d.task_id
      WHERE q.pending=1 AND t.state='unknown' ORDER BY t.updated_at,t.id LIMIT 1`).get() as
      (Omit<VerificationInput, 'criteria'> & { criteria: string }) | undefined;
    return row ? { ...row, criteria: JSON.parse(row.criteria) } : undefined;
  }

  submitLocalDeploymentCheck(input: VerificationInput, result: VerificationResult): boolean {
    const db = this.storage.db;
    return this.storage.transaction(() => {
      const row = db.prepare(`SELECT d.state,r.amount FROM local_deployment_checks q JOIN dispatches d ON d.id=q.dispatch_id
        JOIN tasks t ON t.id=d.task_id JOIN reservations r ON r.dispatch_id=d.id
        WHERE d.id=? AND d.owner_id=? AND d.project_id=? AND t.id=? AND d.operation_id=? AND q.pending=1
          AND t.state='unknown' AND ((d.state='unknown' AND r.state='pending_reconciliation') OR (d.state='succeeded' AND r.state='settled'))`)
        .get(input.dispatchId, input.ownerId, input.projectId, input.taskId, input.artifactRef);
      const deployment = localDeployment(db, input, 'task_id', input.taskId);
      if (!row || !deployment) return false;
      const now = this.clock.now();
      if (row.amount !== deploymentUnits || !this.validLocalDeploymentResult(input, deployment, result)) {
        db.prepare('UPDATE local_deployment_checks SET pending=0 WHERE dispatch_id=?').run(input.dispatchId);
        this.recordEvent(input, 'deployment.reconciliation_unresolved', deployment.id,
          { reason: result.verdict === 'failed' ? result.reason : 'deployment_proof_mismatch' }, now);
        return true;
      }
      db.prepare('UPDATE local_deployment_checks SET pending=0,evidence_hash=? WHERE dispatch_id=?').run(result.evidenceHash, input.dispatchId);
      if (row.state === 'unknown') {
        db.prepare("UPDATE dispatches SET state='succeeded',artifact_ref=? WHERE id=?").run(input.artifactRef, input.dispatchId);
        db.prepare("UPDATE reservations SET state='settled',used=? WHERE dispatch_id=?").run(deploymentUnits, input.dispatchId);
        setLocalPlacementState(db, input, input.dispatchId, 'released', now);
      }
      db.prepare("UPDATE tasks SET state='verifying',updated_at=? WHERE id=?").run(now, input.taskId);
      this.verifyDeployment(input, deployment, result, now);
      return true;
    });
  }

  private deploymentProbeAvailable(scope: Scope, deployment: Deployment): boolean {
    return deployment.health_probe_port === null || (this.healthProbe?.ownerId === scope.ownerId && this.healthProbe.port === deployment.health_probe_port);
  }

  private validLocalDeploymentResult(scope: Scope, deployment: Deployment, result: VerificationResult): result is Extract<VerificationResult, { verdict: 'accepted' }> {
    return result.verdict === 'accepted' && /^[a-f\d]{64}$/.test(result.evidenceHash)
      && deployment.current_deployment_id === deployment.previous_deployment_id
      && this.deploymentProbeAvailable(scope, deployment)
      && (deployment.health_probe_port === null || /^[a-f\d]{64}$/.test(result.deploymentHealthDigest ?? ''))
      && matchesDeployment(result.deployment, deploymentRequest(deployment));
  }

  private verifyDeployment(input: VerificationInput, deployment: Deployment, result: Extract<VerificationResult, { verdict: 'accepted' }>, now: number) {
    const db = this.storage.db;
    const evaluationId = this.recordEvaluation(input, { verdict: 'accepted' }, result.evidenceHash, now);
    const healthEvidenceDigest = deployment.health_probe_port === null ? null : result.deploymentHealthDigest!;
    db.prepare(`UPDATE local_deployments SET evaluation_id=?,health_evidence_digest=?
      WHERE owner_id=? AND project_id=? AND id=? AND evaluation_id IS NULL`)
      .run(evaluationId, healthEvidenceDigest, input.ownerId, input.projectId, deployment.id);
    if (!db.prepare(`UPDATE managed_local_services SET current_deployment_id=? WHERE owner_id=? AND project_id=? AND id=?
      AND current_deployment_id IS ?`).run(deployment.id, input.ownerId, input.projectId, deployment.service_id,
      deployment.previous_deployment_id).changes) throw new Error('Deployment lost its verified base');
    this.recordEvent(input, 'deployment.verified', deployment.id, { evaluationId, releaseId: deployment.release_id,
      rollbackOf: deployment.rollback_of, operationId: input.artifactRef, runbook: deploymentRequest(deployment).runbook,
      ...(healthEvidenceDigest ? { healthEvidenceDigest } : {}) }, now);
    this.wake(input, now, 'deployment_verified');
  }

  submitPublicationReconciliation(input: PublicationReconciliation, result: VerificationResult): boolean {
    const db = this.storage.db;
    return this.storage.transaction(() => {
      const now = this.clock.now();
      const row = db.prepare(`SELECT d.launch_committed_at, d.state, r.amount, r.used, q.check_limit
        FROM fixture_publication_reconciliation q
        JOIN dispatches d ON d.id=q.dispatch_id JOIN tasks t ON t.id=d.task_id
        JOIN reservations r ON r.dispatch_id=d.id JOIN publications p ON p.task_id=t.id
        WHERE d.id=? AND d.owner_id=? AND d.project_id=? AND d.task_id=? AND d.operation_id=?
          AND q.checks=? AND q.due_at=? AND q.due_at<=? AND q.evidence_hash IS NULL
          AND ((d.state='unknown' AND r.state='pending_reconciliation') OR (d.state='succeeded' AND r.state='settled'))
          AND t.state='unknown' AND p.state='unknown'
          AND d.launch_committed_at IS NOT NULL`).get(input.dispatchId, input.ownerId, input.projectId, input.taskId,
        input.artifactRef, input.checks, input.checkDueAt, now);
      if (!row) return false;
      const publication = this.publication(input, 'task_id', input.taskId);
      const receipt = result.verdict === 'accepted' ? result.publication : undefined;
      const hash = result.evidenceHash;
      if (!publication || !this.validPublicationReceipt(publication, receipt, input.artifactRef, Number(row.launch_committed_at), now)
        || row.amount !== fixturePublicationUnits || !hash || !/^[a-f\d]{64}$/.test(hash)) {
        const reason = result.verdict === 'failed' ? result.reason : 'invalid_publication_receipt';
        const delay = publicationRecheckDelays[publicationRecheckDelays.length + 1 - (Number(row.check_limit) - input.checks)];
        const next = delay === undefined ? null : timeAfter(now, delay);
        db.prepare(`UPDATE fixture_publication_reconciliation SET checks=checks+1, due_at=?, last_reason=? WHERE dispatch_id=?`)
          .run(next, reason, input.dispatchId);
        this.recordEvent(input, 'publication.reconciliation_unresolved', input.dispatchId, { reason, next }, now);
        return true;
      }
      db.prepare(`UPDATE fixture_publication_reconciliation SET checks=checks+1, due_at=NULL, last_reason=NULL, evidence_hash=?
        WHERE dispatch_id=?`).run(hash, input.dispatchId);
      if (row.state === 'unknown') {
        db.prepare("UPDATE dispatches SET state='succeeded', artifact_ref=? WHERE id=?").run(input.artifactRef, input.dispatchId);
        db.prepare("UPDATE reservations SET state='settled', used=? WHERE dispatch_id=?").run(fixturePublicationUnits, input.dispatchId);
        setLocalPlacementState(db, input, input.dispatchId, 'released', now);
      }
      db.prepare("UPDATE tasks SET state='verifying', updated_at=? WHERE id=?").run(now, input.taskId);
      const evaluationId = this.recordEvaluation(input, { verdict: 'accepted' }, hash, now);
      this.confirmPublication(input, publication, receipt, evaluationId, now);
      this.recordEvent(input, 'publication.reconciled', input.dispatchId,
        { evaluationId, operationId: input.artifactRef, used: row.used ?? fixturePublicationUnits }, now);
      this.wake(input, now, 'evaluation_recorded');
      return true;
    });
  }

  private validPublicationReceipt(publication: PublicationRow, receipt: PublicationReceipt | undefined, artifactRef: string,
    launchedAt: number, now: number): receipt is PublicationReceipt {
    return !!receipt && receipt.channelId === publication.channel_id && receipt.revisionDigest === publication.revision_digest
      && receipt.externalId === artifactRef && Number.isSafeInteger(receipt.publishedAt) && receipt.publishedAt >= launchedAt
      && receipt.publishedAt <= now && receipt.publishedAt < publication.expires_at;
  }

  private recordEvaluation(input: VerificationInput, result: { verdict: 'accepted' } | { verdict: 'failed'; reason: string },
    hash: string | undefined, now: number): string {
    const db = this.storage.db;
    const evaluationId = randomUUID();
    db.prepare('INSERT INTO evaluations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(evaluationId, input.ownerId, input.projectId, input.taskId, input.dispatchId, 'fixture-json',
        result.verdict, result.verdict === 'accepted' ? 'criteria_matched' : result.reason, input.artifactRef, hash ?? null, now);
    db.prepare('UPDATE tasks SET state=?, updated_at=? WHERE id=?').run(result.verdict, now, input.taskId);
    this.recordEvent(input, 'evaluation.recorded', input.dispatchId, { evaluationId, verdict: result.verdict }, now);
    return evaluationId;
  }

  private recordModelTextEvaluation(input: VerificationInput, result: VerificationResult, now: number): void {
    const verdict = result.verdict === 'accepted' && !result.modelUsage
      ? { verdict: 'failed' as const, reason: input.criteria.kind === 'claudeText' ? 'invalid_claude_receipt' : 'invalid_codex_receipt' } : result;
    const evaluationId = this.recordEvaluation(input, verdict, result.evidenceHash, now);
    if (result.modelUsage) this.recordEvent(input, input.criteria.kind === 'claudeText' ? 'claude.turn_metered' : 'codex.turn_metered', input.taskId,
      { evaluationId, artifactRef: input.artifactRef, evidenceDigest: result.evidenceHash, usage: result.modelUsage }, now);
    this.wake(input, now, 'evaluation_recorded');
  }

  submitVerification(input: VerificationInput, result: VerificationResult): boolean {
    const db = this.storage.db;
    return this.storage.transaction(() => {
      const row = db.prepare(`SELECT t.goal_id, t.goal_version, d.launch_committed_at, json_extract(t.criteria,'$.kind') AS kind
        FROM tasks t JOIN dispatches d ON t.id=d.task_id
        WHERE t.id=? AND t.owner_id=? AND t.project_id=? AND d.id=? AND d.artifact_ref=?
          AND t.state='verifying' AND d.state='succeeded'`)
        .get(input.taskId, input.ownerId, input.projectId, input.dispatchId, input.artifactRef);
      if (!row) return false;
      const now = this.clock.now();
      if (isModelText(row.kind)) {
        this.recordModelTextEvaluation(input, result, now);
        return true;
      }
      const deployment = localDeployment(db, input, 'task_id', input.taskId);
      if (deployment) {
        if (this.validLocalDeploymentResult(input, deployment, result)) this.verifyDeployment(input, deployment, result, now);
        else {
          db.prepare('INSERT INTO local_deployment_checks VALUES (?,1,NULL)').run(input.dispatchId);
          db.prepare("UPDATE tasks SET state='unknown',updated_at=? WHERE id=?").run(now, input.taskId);
          this.recordEvent(input, 'deployment.evidence_unverified', deployment.id,
            { reason: result.verdict === 'failed' ? result.reason : 'deployment_proof_mismatch' }, now);
        }
        return true;
      }
      const publication = this.publication(input, 'task_id', input.taskId);
      const measurement = this.measurements(input, input.taskId, now)[0];
      const receipt = result.verdict === 'accepted' ? result.publication : undefined;
      const metric = result.verdict === 'accepted' ? result.metric : undefined;
      const invalidPublication = publication
        && !this.validPublicationReceipt(publication, receipt, input.artifactRef, Number(row.launch_committed_at), now);
      if (publication && (invalidPublication || result.verdict === 'failed')) {
        this.queuePublicationReconciliation(input, publication.id, input.dispatchId, now);
        db.prepare("UPDATE tasks SET state='unknown', updated_at=? WHERE id=?").run(now, input.taskId);
        this.recordEvent(input, 'publication.receipt_unverified', input.dispatchId,
          { reason: result.verdict === 'failed' ? result.reason : 'invalid_publication_receipt' }, now);
        this.wake(input, now, 'evaluation_recorded');
        return true;
      }
      const invalidMeasurement = measurement && (!metric || metric.value !== 1 || !Number.isSafeInteger(metric.observedAt)
        || metric.observedAt < Math.max(measurement.windowEnd, Number(row.launch_committed_at))
        || metric.observedAt > Math.min(now, measurement.retryDeadline)
        || !Object.entries(this.measurementRequest(measurement)).every(([key, value]) => Reflect.get(metric, key) === value));
      const verdict = invalidMeasurement ? { verdict: 'failed' as const, reason: 'invalid_metric_receipt' } : result;
      const evaluationId = this.recordEvaluation(input, verdict, result.evidenceHash, now);
      const work = taskWorkRequest(db, input, input.taskId);
      if (row.kind === 'workspaceSnapshot') {
        if (verdict.verdict === 'accepted') this.recordEvent(input, 'workspace.snapshot_verified', input.taskId,
          { evaluationId, artifactRef: input.artifactRef, evidenceDigest: result.evidenceHash }, now);
      } else if (work) {
        if (verdict.verdict === 'accepted' && this.workRequestAuthority(work, now)) {
          db.prepare('UPDATE work_requests SET evaluation_id=? WHERE owner_id=? AND project_id=? AND id=? AND evaluation_id IS NULL')
            .run(evaluationId, input.ownerId, input.projectId, work.id);
          this.recordEvent(input, 'work_request.completed', work.id, { evaluationId }, now);
        }
      } else if (publication) {
        if (verdict.verdict === 'accepted' && receipt) this.confirmPublication(input, publication, receipt, evaluationId, now);
      } else if (measurement) {
        if (verdict.verdict === 'accepted' && metric) {
          const reportId = recordMeasuredFixture(db, input, measurement.commitmentId, evaluationId, metric,
            verdict.evidenceHash, now);
          this.fulfillTaskCommitments(input, evaluationId);
          this.recordEvent(input, 'measurement.recorded', measurement.commitmentId,
            { evaluationId, value: metric.value, reportId }, now);
        }
      } else if (verdict.verdict === 'accepted' && !this.taskHasDisposedCommitment(input, input.taskId)) {
        db.prepare('INSERT INTO outcomes VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(randomUUID(), input.ownerId, input.projectId, row.goal_id, row.goal_version, evaluationId, 'fixture_value_verified', now);
        this.fulfillTaskCommitments(input, evaluationId);
      }
      this.wake(input, now, 'evaluation_recorded');
      return true;
    });
  }

  private taskHasDisposedCommitment(scope: Scope, taskId: string): boolean {
    return !!this.storage.db.prepare(`SELECT 1 FROM commitment_task_bindings b JOIN commitment_dispositions d
      ON d.owner_id=b.owner_id AND d.project_id=b.project_id AND d.commitment_id=b.commitment_id
      WHERE b.owner_id=? AND b.project_id=? AND b.task_id=? LIMIT 1`).get(scope.ownerId, scope.projectId, taskId);
  }

  private fulfillTaskCommitments({ ownerId, projectId, taskId }: VerificationInput, evaluationId: string) {
    this.storage.db.prepare(`UPDATE commitments AS c SET evaluation_id=? WHERE c.owner_id=? AND c.project_id=?
      AND c.id IN (SELECT b.commitment_id FROM commitment_task_bindings b JOIN open_commitments open
        ON open.owner_id=b.owner_id AND open.project_id=b.project_id AND open.id=b.commitment_id
        WHERE b.owner_id=c.owner_id AND b.project_id=c.project_id AND b.task_id=?)`)
      .run(evaluationId, ownerId, projectId, taskId);
  }

  events(ownerId: string, after: number, limit = 100, projectId?: string) {
    return this.storage.db.prepare(`SELECT sequence, event_id AS eventId, project_id AS projectId, type,
      occurred_at AS occurredAt, correlation_id AS correlationId, payload FROM outbox
      WHERE owner_id=? AND sequence>? AND (? IS NULL OR project_id=?) ORDER BY sequence LIMIT ?`)
      .all(ownerId, after, projectId ?? null, projectId ?? null, limit)
      .map(row => ({ ...row, schemaVersion: 1, payload: JSON.parse(String(row.payload)) }));
  }

  reports(ownerId: string, after: number, limit = 100) {
    return fixtureMeasurementReports(this.storage.db, ownerId, after, limit);
  }

  finance(ownerId: string, after: number, limit = 100) {
    return financeReceipts(this.storage.db, ownerId, after, limit);
  }

  sharedFinance(ownerId: string) {
    return sharedFinance(this.storage.db, ownerId);
  }

  briefs(ownerId: string, after: number, limit = 100, recent = false) {
    return projectBriefs(this.storage.db, ownerId, after, limit, undefined, recent);
  }

  attention(ownerId: string, after: number, limit = 100, recent = false) {
    return ownerAttentionDigests(this.storage.db, ownerId, after, limit, recent);
  }

  memories(ownerId: string, after: number, limit = 100) {
    return projectMemoryHistory(this.storage.db, ownerId, this.clock.now(), after, limit);
  }

  attentionPolicy(ownerId: string) {
    return this.storage.db.prepare(`SELECT interval_ms AS intervalMs,time_zone AS timeZone,quiet_start AS quietStartMinute,
      quiet_end AS quietEndMinute,daily_limit AS dailyLimit,max_decisions AS maxDecisionsPerDigest,next_at AS nextAt
      FROM owner_attention_policies WHERE owner_id=?`).get(ownerId) ?? null;
  }

  produceDueAttention(): boolean {
    return this.storage.transaction(() => produceOwnerAttention(this.storage.db, this.clock.now()));
  }

  fixturePublicationPreview(ownerId: string, projectId: string, publicationId: string) {
    const db = this.storage.db;
    const decision = pendingOwnerDecisions(db, ownerId, this.clock.now(), projectId, publicationId)[0];
    if (!decision) return;
    const preview = db.prepare(`SELECT r.body AS content, project.version AS projectVersion
      FROM content_revisions r JOIN projects project ON project.owner_id=r.owner_id AND project.id=r.project_id
      WHERE r.owner_id=? AND r.project_id=? AND r.id=?`).get(ownerId, projectId, decision.revisionId!);
    if (preview) return { ...decision, ...preview };
  }

  inbox(ownerId: string) {
    const now = this.clock.now();
    const productOperations = this.latestProductOperations(ownerId);
    return {
      ideas: this.ideas(ownerId).filter(idea => idea.convertedProjectId === null),
      pendingDecisions: pendingOwnerDecisions(this.storage.db, ownerId, now),
      pendingSupportReviews: pendingSupportReviews(this.storage.db, ownerId),
      pendingOwnerMessages: ownerMessages(this.storage.db, ownerId, 0, 100, true, now),
      risks: ownerRiskSnapshot(this.storage.db, ownerId, now),
      latestBriefs: latestProjectBriefs(this.storage.db, ownerId),
      ...(productOperations.length ? { productOperations } : {}),
    };
  }

  feedback(ownerId: string, after: number, limit = 100) {
    return feedbackReceipts(this.storage.db, ownerId, after, limit);
  }

  experimentAssessments(ownerId: string, after: number, limit = 100) {
    return experimentAssessments(this.storage.db, ownerId, after, limit);
  }

  publicationReachReports(ownerId: string, after: number, limit = 100, recent = false) {
    return publicationReachReports(this.storage.db, ownerId, after, limit, recent);
  }

  hasWechatGrant(ownerId: string, projectId: string, accountId: string, expectedVersion: number) {
    const scope = { ownerId, projectId };
    return this.project(scope)?.version === expectedVersion && !!wechatGrant(this.storage.db, scope, accountId);
  }

  async readWechatArticles(ownerId: string, raw: unknown, configured?: WechatReader | WechatReaderFor, signal?: AbortSignal) {
    const request = wechatReadRequestSchema.parse(raw);
    const { accountId, publishedOn } = request;
    const scope = { ownerId, projectId: request.projectId };
    const db = this.storage.db;
    const grant = wechatGrant(db, scope, accountId);
    if (!grant) return { status: 'denied' as const, reason: 'wechat_read_not_granted' };
    const adapter = resolveWechatReader(configured, scope.projectId, accountId);
    if (!adapter) return { status: 'unavailable' as const, reason: 'wechat_adapter_not_configured' };
    const now = this.clock.now();
    if (!validWechatReadDate(publishedOn, now)) return { status: 'invalid' as const, reason: 'wechat_read_date_invalid' };
    const result = await adapter.read(publishedOn, now, signal);
    return this.storage.transaction(() => {
      if (wechatGrant(db, scope, accountId)?.version !== grant.version) {
        return { status: 'denied' as const, reason: 'wechat_read_grant_changed' };
      }
      if (result.status !== 'observed') return result;
      return this.captureWechatRead({ ...scope, accountId, publishedOn, version: Number(grant.version) }, result, this.clock.now());
    });
  }

  private captureWechatRead(read: WechatReadGrant, result: Extract<WechatReadResult, { status: 'observed' }>, now: number) {
    const receipt = saveWechatRead(this.storage.db, read, result, now);
    if (receipt.changed) this.recordEvent(read, 'wechat.articles_observed', read.accountId,
      { publishedOn: read.publishedOn, revision: receipt.revision, sourceDigest: result.sourceDigest, freshness: result.snapshot.freshness }, now);
    return { status: receipt.changed ? 'recorded' as const : 'duplicate' as const, sequence: receipt.sequence, revision: receipt.revision };
  }

  async synchronizeWechat(ownerId: string, configured: WechatReader | WechatReaderFor, stopping: AbortSignal): Promise<boolean> {
    if (stopping.aborted) return false;
    const db = this.storage.db;
    const claim = this.storage.transaction(() => claimWechatBackfill(db, ownerId, this.clock.now(),
      (projectId, accountId) => Boolean(resolveWechatReader(configured, projectId, accountId))));
    if (!claim) return false;
    const reader = resolveWechatReader(configured, claim.projectId, claim.accountId)!;
    const result = await reader.read(claim.publishedOn, this.clock.now(), stopping);
    if (stopping.aborted) return true;
    this.storage.transaction(() => {
      const now = this.clock.now();
      const next = finishWechatBackfill(db, claim, result, now);
      if (!next) return;
      if (result.status === 'observed') this.captureWechatRead(claim, result, now);
      this.recordEvent(claim, 'wechat.backfill_checked', claim.backfillId,
        { publishedOn: claim.publishedOn, ...next }, now);
    });
    return true;
  }

  wechatReads(ownerId: string, after: number, limit = 100) {
    return wechatReadHistory(this.storage.db, ownerId, after, limit);
  }

  wechatBackfills(ownerId: string, after: number, limit = 100) {
    return wechatBackfillHistory(this.storage.db, ownerId, after, limit);
  }

  wechatReachReports(ownerId: string, after: number, limit = 100, recent = false) {
    return wechatReachReports(this.storage.db, ownerId, after, limit, recent);
  }

  produceDueBrief(): boolean {
    return this.storage.transaction(() => {
      const now = this.clock.now();
      const result = produceProjectBrief(this.storage.db, now);
      if (!result) return false;
      this.recordEvent(result, 'owner.brief_available', result.briefId, { briefId: result.briefId, scheduledAt: result.scheduledAt }, now);
      return true;
    });
  }

  audit(ownerId: string, after: number, limit = 100, projectId?: string) {
    return this.storage.db.prepare(`SELECT rowid AS sequence, id AS decisionId, command_id AS commandId,
      project_id AS projectId, type, digest, verdict, reason, entity_version AS entityVersion, recorded_at AS recordedAt
      FROM decisions WHERE actor_id=? AND rowid>? AND (? IS NULL OR project_id=?) ORDER BY rowid LIMIT ?`)
      .all(ownerId, after, projectId ?? null, projectId ?? null, limit);
  }

  exportProject(ownerId: string, projectId: string) {
    return this.storage.transaction(() => {
      const now = this.clock.now();
      const [current] = this.status(ownerId, projectId, now);
      if (!current) return;
      const { workspace, ...project } = current;
      return {
        schemaVersion: 1, kind: 'perpetua.project-operations', exportedAt: now, project,
        pendingDecisions: pendingOwnerDecisions(this.storage.db, ownerId, now, projectId),
        pendingSupportReviews: pendingSupportReviews(this.storage.db, ownerId, projectId),
        risks: ownerRiskSnapshot(this.storage.db, ownerId, now, projectId),
        briefs: projectBriefs(this.storage.db, ownerId, 0, -1, projectId),
        events: this.events(ownerId, 0, -1, projectId),
        decisions: this.audit(ownerId, 0, -1, projectId),
      };
    }, 'deferred');
  }

  private project({ ownerId, projectId }: Scope) {
    const row = this.storage.db.prepare('SELECT * FROM projects WHERE owner_id=? AND id=?')
      .get(ownerId, projectId) as ProjectRow | undefined;
    return row ? fromRow(row) : undefined;
  }

  private responsibility({ ownerId, projectId }: Scope) {
    return this.storage.db.prepare(`SELECT id, employee_id AS employeeId, charter_revision AS charterRevision, generation
      FROM responsibilities WHERE owner_id=? AND project_id=?`).get(ownerId, projectId) as
      (PlanningInput['responsibility'] & { charterRevision: number }) | undefined;
  }

  acceptResponsibilityTransfer(ownerId: string, transferId: string, token: string) {
    if (!/^[0-9a-f]{64}$/.test(token)) return false;
    return this.storage.transaction(() => {
      const db = this.storage.db;
      const now = this.clock.now();
      const transfer = db.prepare(`SELECT * FROM responsibility_transfers
        WHERE owner_id=? AND id=? AND state='pending' AND expires_at>?`).get(ownerId, transferId, now);
      if (!transfer || !timingSafeEqual(Buffer.from(String(transfer.acceptance_digest), 'hex'),
        createHash('sha256').update(token).digest())) return false;
      const scope = { ownerId, projectId: String(transfer.project_id) };
      const responsibility = this.responsibility(scope);
      if (responsibility?.employeeId !== transfer.from_employee_id || responsibility?.generation !== transfer.generation) return false;
      const target = String(transfer.target_employee_id);
      const employee = db.prepare('SELECT owner_id FROM employees WHERE id=?').get(target);
      if (employee && employee.owner_id !== ownerId) return false;
      if (db.prepare(`SELECT 1 FROM dispatches d JOIN tasks t ON t.id=d.task_id
        LEFT JOIN local_placements p ON p.dispatch_id=d.id LEFT JOIN reservations r ON r.dispatch_id=d.id
        WHERE d.owner_id=? AND d.project_id=? AND (d.state IN ('claimed','running')
          OR t.state='verifying' OR (d.state='unknown' AND (p.state IS NOT 'released' OR r.state IS NOT 'settled'))) LIMIT 1`)
        .get(ownerId, scope.projectId)) return false;
      if (!employee) db.prepare('INSERT INTO employees(owner_id,id,created_at,is_default) VALUES (?,?,?,0)').run(ownerId, target, now);
      db.prepare(`UPDATE responsibilities SET employee_id=?,generation=generation+1,updated_at=? WHERE owner_id=? AND project_id=?`)
        .run(target, now, ownerId, scope.projectId);
      db.prepare(`UPDATE responsibility_transfers SET state='accepted',resolved_at=? WHERE owner_id=? AND id=?`)
        .run(now, ownerId, transferId);
      db.prepare('UPDATE projects SET version=version+1,updated_at=? WHERE owner_id=? AND id=?').run(now, ownerId, scope.projectId);
      this.recordEvent(scope, 'responsibility.transfer_accepted', transferId, { employeeId: target, generation: responsibility.generation + 1 }, now);
      this.wake(scope, now, 'responsibility_transfer_accepted');
      return true;
    });
  }

  private goals({ ownerId, projectId }: Scope, availableAt?: number): Goal[] {
    const now = availableAt ?? this.clock.now();
    const rows = this.storage.db.prepare(`SELECT g.*, (a.outcome_id IS NOT NULL) AS achieved,
        w.commitment_id AS window_commitment_id
      FROM goals g LEFT JOIN goal_achievements a
        ON a.owner_id=g.owner_id AND a.project_id=g.project_id AND a.goal_id=g.id AND a.goal_version=g.version
      LEFT JOIN goal_cadences cadence ON cadence.owner_id=g.owner_id AND cadence.project_id=g.project_id
        AND cadence.goal_id=g.id AND cadence.goal_version=g.version
      LEFT JOIN commitment_windows w ON w.owner_id=g.owner_id AND w.project_id=g.project_id
        AND w.goal_id=g.id AND w.goal_version=g.version AND w.window_start<=? AND w.window_end>?
      WHERE g.owner_id=? AND g.project_id=?
      ${availableAt !== undefined ? `AND g.state='active' AND json_extract(g.criteria,'$.kind')<>'ideaExploration' AND a.outcome_id IS NULL AND (
        (cadence.goal_id IS NULL AND NOT EXISTS (SELECT 1 FROM tasks t
        WHERE t.owner_id=g.owner_id AND t.project_id=g.project_id AND t.goal_id=g.id AND t.goal_version=g.version
          AND t.state!='cancelled' AND json_extract(t.criteria,'$.kind') IN ('fixtureValue','dshText')
          AND json_extract(t.criteria,'$.workRequestId') IS NULL
        ) AND NOT EXISTS (SELECT 1 FROM commitment_dispositions d JOIN commitments c
          ON c.owner_id=d.owner_id AND c.project_id=d.project_id AND c.id=d.commitment_id
          WHERE c.owner_id=g.owner_id AND c.project_id=g.project_id AND c.goal_id=g.id AND c.goal_version=g.version
            AND NOT EXISTS (SELECT 1 FROM measurement_specs m WHERE m.owner_id=c.owner_id AND m.project_id=c.project_id
              AND m.commitment_id=c.id)
        )) OR (w.commitment_id IS NOT NULL AND w.task_id IS NULL AND EXISTS (SELECT 1 FROM open_commitments open
          WHERE open.owner_id=w.owner_id AND open.project_id=w.project_id AND open.id=w.commitment_id)))` : ''} ORDER BY g.id`)
      .all(now, now, ownerId, projectId) as unknown as GoalRow[];
    return rows.map(row => ({
      id: row.id, title: row.title, baseline: row.baseline, target: row.target, criteria: JSON.parse(row.criteria),
      reviewIntervalMs: row.review_interval_ms, version: row.version, kind: row.kind, achieved: !!row.achieved,
      ...(row.window_commitment_id ? { commitmentId: row.window_commitment_id } : {}),
    }));
  }

  private apply(scope: Scope, command: OwnerCommand, now: number): Outcome {
    const { ownerId, projectId } = scope;
    const db = this.storage.db;
    const project = this.project(scope);
    const deny = (reason: string): Outcome => ({ verdict: 'deny', reason, entityVersion: project?.version ?? null });
    if (command.type === 'CaptureIdea') {
      const captured = new IdeaExploration(db, this, { now: () => now }).capture(ownerId,
        { ...command.payload, proposedProjectId: projectId });
      return captured.status === 'captured' ? { verdict: 'allow', reason: 'idea_captured', entityVersion: captured.version,
        ...(captured.replayed ? { unchanged: true as const } : {}) } : deny(captured.reason);
    }
    if (command.type === 'CreateProject') {
      if (project) return deny('project_already_exists');
      this.createProject(scope, command.payload, now);
      return { verdict: 'allow', reason: 'project_created', entityVersion: 1 };
    }
    if (command.type === 'ConfirmCharter') {
      const data = command.payload;
      if (project) return deny('project_already_exists');
      const idea = db.prepare(`SELECT version, converted_project_id,state FROM ideas WHERE owner_id=? AND id=? AND proposed_project_id=?`)
        .get(ownerId, data.ideaId, projectId);
      if (!idea || idea.converted_project_id !== null || !['captured','triaged','proposed'].includes(String(idea.state))) return deny('idea_not_convertible');
      if (idea.version !== data.ideaVersion) return deny('idea_version_conflict');
      const laboratory = new IdeaExploration(db, this, { now: () => now });
      const convertible = laboratory.checkConversion(ownerId, data.ideaId, data.ideaVersion, data.reportDigest);
      if (convertible.status === 'denied') return deny(convertible.reason);
      if (data.commitment.dueAt <= now) return deny('commitment_due_in_past');
      if (data.goal.recurrence && !supportsRecurrence(data.goal.kind ?? 'achievement')) return deny('goal_kind_has_no_cadence');
      this.createProject(scope, data.project, now);
      this.activateCharter(scope, data.charter, now);
      this.setGoal(scope, data.goal, now);
      this.setBudget(scope, data.units);
      db.prepare(`INSERT INTO commitments
        (owner_id, project_id, id, goal_id, goal_version, deliverable, due_at, created_at)
        VALUES (?, ?, ?, ?, 1, ?, ?, ?)`)
        .run(ownerId, projectId, data.commitment.id, data.goal.goalId, data.commitment.deliverable, data.commitment.dueAt, now);
      if (data.goal.recurrence) {
        initializeCadence(db, scope, { id: data.goal.goalId, version: 1 },
          { periodMs: data.goal.recurrence.periodMs, deliverable: data.commitment.deliverable }, now,
          { commitmentId: data.commitment.id, dueAt: data.commitment.dueAt });
      }
      db.prepare("UPDATE ideas SET converted_project_id=?,state='converted',decision_id=?,updated_at=?,version=version+1 WHERE owner_id=? AND id=?")
        .run(projectId, command.commandId, now, ownerId, data.ideaId);
      return { verdict: 'allow', reason: 'charter_confirmed', entityVersion: 1 };
    }
    if (!project) return deny('project_not_found');
    if (project.version !== command.expectedVersion) return deny('version_conflict');
    if (command.type === 'ConfigureOwnerAttention') {
      const error = configureOwnerAttention(db, ownerId, command.payload, now);
      if (error) return deny(error);
      return { verdict: 'allow', reason: 'attention_configured', entityVersion: project.version, unchanged: true };
    }
    if (command.type === 'SetPortfolioBudget') {
      const { units } = command.payload;
      db.prepare(`INSERT INTO portfolio_budget_accounts VALUES (?, ?)
        ON CONFLICT(owner_id) DO UPDATE SET limit_units=excluded.limit_units`).run(ownerId, units);
      this.recordEvent(scope, 'portfolio.budget_set', command.commandId, { units }, now);
      this.wakePortfolio(ownerId, now, 'portfolio_budget_changed');
      return { verdict: 'allow', reason: 'portfolio_budget_set', entityVersion: project.version, unchanged: true };
    }
    if (command.type === 'RecordLocalPlanningAllowance') {
      const error = recordLocalPlanningAllowance(db, ownerId, command.payload, now);
      if (error) return deny(error);
      this.recordEvent(scope, 'planning.allowance_recorded', command.commandId, command.payload, now);
      this.wakePortfolio(ownerId, now, 'local_planning_allowance_recorded');
      return { verdict: 'allow', reason: 'local_planning_allowance_recorded', entityVersion: project.version, unchanged: true };
    }
    const pendingTransfer = db.prepare(`SELECT id FROM responsibility_transfers
      WHERE owner_id=? AND project_id=? AND state='pending'`).get(ownerId, projectId);
    if (pendingTransfer && !(command.type === 'RecordProjectDirective' && command.payload.kind === 'stop')
      && !['CancelResponsibilityTransfer', 'DecideCommitment', 'RevokeMandate', 'RevokeLocalNode', 'RevokeLocalPlanner', 'RevokeFixtureSource',
      'RevokeGitHubReleaseSource', 'RevokeDshWorkRequestMandate', 'RevokeWechatArticleRead', 'CancelWechatBackfill',
      'WithdrawProjectMemory', 'StopFixtureExperiment',
      'ReconcileDshDispatch', 'ReconcileCodexDispatch', 'ReconcileClaudeDispatch', 'RecheckFixturePublication', 'RecheckLocalDeployment'].includes(command.type)) {
      return deny('responsibility_transfer_pending');
    }
    switch (command.type) {
      case 'RequestCodexText':
      case 'RequestClaudeText': {
        const provider = command.type === 'RequestCodexText' ? 'codex' : 'claude';
        const kind = provider === 'codex' ? 'codexText' : 'claudeText';
        const data = command.payload;
        if (project.state !== 'active') return deny('project_not_active');
        if (data.expiresAt <= now) return deny(provider + '_text_expired');
        const goal = this.goals(scope).find(candidate => candidate.id === data.goalId && !candidate.achieved);
        const responsibility = this.responsibility(scope);
        if (!goal || !responsibility) return deny(provider + '_goal_unavailable');
        if (data.snapshot && !db.prepare(`SELECT 1 FROM evaluations e JOIN tasks t ON t.id=e.task_id
          WHERE e.owner_id=? AND e.project_id=? AND t.goal_id=? AND t.goal_version=? AND t.state='accepted'
          AND json_extract(t.criteria,'$.kind')='workspaceSnapshot' AND e.verdict='accepted' AND e.artifact_ref=? AND e.evidence_hash=?`)
          .get(ownerId, projectId, goal.id, goal.version, data.snapshot.artifactRef, data.snapshot.evidenceDigest)) return deny(provider + '_snapshot_unverified');
        const offer = this.localNode(now);
        if (!isFreshLocalOffer(offer, now) || !acceptsLocalTask(offer, scope, kind)
          || !localProjectGrant(db, scope, offer, now).slots) return deny(provider + '_text_unavailable');
        if (!this.hasBudget(scope, 1)) return deny('insufficient_budget');
        this.enqueue(scope, goal, { goalId: goal.id, instruction: data.prompt, justification: 'Owner authorized a ' + provider + ' text turn', units: 1 },
          { kind, expectedSha256: data.expectedSha256, charterRevision: responsibility.charterRevision, expiresAt: data.expiresAt,
            ...(data.snapshot ? { snapshot: data.snapshot } : {}) },
          0, now, command.commandId, 0);
        break;
      }
      case 'RequestWorkspaceSnapshot': {
        const data = command.payload;
        if (project.state !== 'active') return deny('project_not_active');
        if (data.expiresAt <= now) return deny('workspace_snapshot_expired');
        if (new Set(data.files.map(file => file.path)).size !== data.files.length) return deny('workspace_paths_repeated');
        const goal = this.goals(scope).find(candidate => candidate.id === data.goalId && !candidate.achieved);
        const responsibility = this.responsibility(scope);
        if (!goal || !responsibility) return deny('workspace_goal_unavailable');
        const repository = snapshotRepository(this.workspace, ownerId, project.workspace);
        const offer = this.localNode(now);
        if (!repository || !isFreshLocalOffer(offer, now) || !acceptsLocalTask(offer, scope, 'workspaceSnapshot')
          || !localProjectGrant(db, scope, offer, now).slots) return deny('workspace_snapshot_unavailable');
        if (!this.hasBudget(scope, 1)) return deny('insufficient_budget');
        this.enqueue(scope, goal, { goalId: goal.id, instruction: 'Capture approved Git snapshot files',
          justification: 'Owner authorized immutable revision and file digests', units: 1 }, {
          kind: 'workspaceSnapshot', request: { repository, revision: data.revision, files: data.files },
          charterRevision: responsibility.charterRevision, expiresAt: data.expiresAt,
        }, 0, now, command.commandId, 0);
        break;
      }
      case 'GrantWechatArticleRead': {
        if (project.state === 'draft') return deny('project_not_activated');
        const { accountId } = command.payload;
        if (!db.prepare(`INSERT INTO wechat_article_read_grants VALUES (?,?,?,1,NULL)
          ON CONFLICT(owner_id,account_id) DO UPDATE SET revoked_at=NULL,version=wechat_article_read_grants.version+1
          WHERE wechat_article_read_grants.project_id=excluded.project_id`).run(ownerId, projectId, accountId).changes) {
          return deny('wechat_account_scope_conflict');
        }
        cancelWechatBackfillsForGrant(db, scope, accountId);
        break;
      }
      case 'RevokeWechatArticleRead':
        if (!db.prepare(`UPDATE wechat_article_read_grants SET revoked_at=?,version=version+1
          WHERE owner_id=? AND project_id=? AND account_id=? AND revoked_at IS NULL`)
          .run(now, ownerId, projectId, command.payload.accountId).changes) return deny('wechat_grant_not_found');
        cancelWechatBackfillsForGrant(db, scope, command.payload.accountId);
        break;
      case 'ScheduleWechatBackfill': {
        const error = scheduleWechatBackfill(db, scope, command.payload, now);
        if (error) return deny(error);
        this.recordEvent(scope, 'wechat.backfill_scheduled', command.payload.backfillId, command.payload, now);
        return { verdict: 'allow', reason: 'wechat_backfill_scheduled', entityVersion: project.version, unchanged: true };
      }
      case 'DiagnoseWechatArticleReach': {
        const result = diagnoseWechatReach(db, scope, command.payload, now);
        if ('reason' in result && result.reason) return deny(result.reason);
        if ('revision' in result) {
          this.recordEvent(scope, 'wechat.reach_diagnosed', command.payload.accountId, {
            target: command.payload.target, windowDays: command.payload.windowDays, revision: result.revision, digest: result.digest,
          }, now);
        }
        return { verdict: 'allow', reason: 'revision' in result ? 'wechat_reach_recorded' : 'wechat_reach_unchanged',
          entityVersion: project.version, unchanged: true };
      }
      case 'ResumeWechatBackfill': {
        const { backfillId } = command.payload;
        if (!db.prepare(`UPDATE wechat_read_backfills AS q SET state='pending',attempts=0,last_reason=NULL,provider_code=NULL,due_at=?
          WHERE owner_id=? AND project_id=? AND id=? AND state='blocked' AND EXISTS (SELECT 1 FROM wechat_article_read_grants g
          WHERE g.owner_id=q.owner_id AND g.project_id=q.project_id AND g.account_id=q.account_id
            AND g.version=q.grant_version AND g.revoked_at IS NULL)`).run(now, ownerId, projectId, backfillId).changes) {
          return deny('wechat_backfill_not_resumable');
        }
        this.recordEvent(scope, 'wechat.backfill_resumed', backfillId, {}, now);
        return { verdict: 'allow', reason: 'wechat_backfill_resumed', entityVersion: project.version, unchanged: true };
      }
      case 'CancelWechatBackfill': {
        const { backfillId } = command.payload;
        if (!db.prepare(`UPDATE wechat_read_backfills SET state='cancelled',last_reason='owner_cancelled',provider_code=NULL,
          claim_token=NULL,claim_expires_at=NULL WHERE owner_id=? AND project_id=? AND id=? AND state IN ('pending','blocked')`)
          .run(ownerId, projectId, backfillId).changes) return deny('wechat_backfill_not_cancellable');
        this.recordEvent(scope, 'wechat.backfill_cancelled', backfillId, {}, now);
        return { verdict: 'allow', reason: 'wechat_backfill_cancelled', entityVersion: project.version, unchanged: true };
      }
      case 'RecordCustomerFeedback':
      case 'ReviewCustomerFeedback': {
        if (project.state === 'draft') return deny('project_not_activated');
        const recording = command.type === 'RecordCustomerFeedback';
        const result = recording ? recordCustomerFeedback(db, scope, command.payload, now) : reviewCustomerFeedback(db, scope, command.payload, now);
        if (result.state === 'denied') return deny(result.reason);
        if (result.state === 'duplicate') {
          return { verdict: 'allow', reason: 'feedback_already_recorded', entityVersion: project.version, unchanged: true };
        }
        this.recordEvent(scope, recording ? 'feedback.captured' : 'feedback.reviewed', result.feedbackId,
          recording ? { topic: command.payload.topic } : { disposition: command.payload.disposition, revision: command.payload.revision }, now);
        return { verdict: 'allow', reason: recording ? 'feedback_captured' : 'feedback_reviewed', entityVersion: project.version, unchanged: true };
      }
      case 'ProposeWorkRequest': {
        if (project.state !== 'active') return deny('project_not_active');
        const goal = this.goals(scope).find(item => item.id === command.payload.goalId && !item.achieved);
        const responsibility = this.responsibility(scope);
        if (!goal || !responsibility) return deny('work_request_goal_unavailable');
        const dshPrompt = goal.criteria.kind === 'dshText' ? goal.criteria.prompt : undefined;
        if (dshPrompt && command.payload.expected !== goal.criteria.expected) return deny('work_request_criterion_mismatch');
        const reason = proposeWorkRequest(db, scope, command.payload, { goalVersion: goal.version,
          charterRevision: responsibility.charterRevision, generation: responsibility.generation, dshPrompt }, now);
        if (reason) return deny(reason);
        this.recordEvent(scope, 'work_request.proposed', command.payload.requestId,
          { fromRole: command.payload.fromRole, toRole: command.payload.toRole, deadline: command.payload.deadline }, now);
        break;
      }
      case 'CancelWorkRequest': {
        const { requestId, reason } = command.payload;
        const row = db.prepare(`SELECT w.task_id,d.id AS dispatchId,d.state AS dispatchState FROM work_requests w
          LEFT JOIN dispatches d ON d.task_id=w.task_id WHERE w.owner_id=? AND w.project_id=? AND w.id=? AND w.cancelled_at IS NULL
            AND w.expired_at IS NULL AND w.deadline>? AND w.evaluation_id IS NULL AND w.response IS NOT 'rejected'`)
          .get(ownerId, projectId, requestId, now);
        if (!row) return deny('work_request_not_cancellable');
        if (row.task_id && row.dispatchState !== 'queued' && row.dispatchState !== 'claimed') return deny('work_request_not_cancellable');
        db.prepare('UPDATE work_requests SET cancelled_at=?,cancel_reason=? WHERE owner_id=? AND project_id=? AND id=?')
          .run(now, reason, ownerId, projectId, requestId);
        if (row.task_id) this.cancelQueued(scope, String(row.dispatchId), String(row.task_id), 'work_request_cancelled', now);
        this.recordEvent(scope, 'work_request.cancelled', requestId, { reason }, now);
        break;
      }
      case 'GrantDshWorkRequestMandate': {
        if (project.state !== 'active') return deny('project_not_active');
        const { requestId, expiresAt } = command.payload;
        const request = db.prepare(`SELECT deadline FROM work_requests WHERE owner_id=? AND project_id=? AND id=? AND dsh_prompt IS NOT NULL
          AND task_id IS NULL AND cancelled_at IS NULL AND response IS NOT 'rejected'`).get(ownerId, projectId, requestId);
        if (!request) return deny('dsh_work_request_not_grantable');
        if (expiresAt <= now || expiresAt > Number(request.deadline)) return deny('dsh_work_request_mandate_expiry_invalid');
        db.prepare(`INSERT INTO dsh_work_request_mandates VALUES (?,?,?,?,NULL,1)
          ON CONFLICT(owner_id,project_id,request_id) DO UPDATE SET expires_at=excluded.expires_at,revoked_at=NULL,
          version=dsh_work_request_mandates.version+1`).run(ownerId, projectId, requestId, expiresAt);
        this.recordEvent(scope, 'work_request.mandate_granted', requestId, { expiresAt }, now);
        break;
      }
      case 'RevokeDshWorkRequestMandate': {
        const { requestId } = command.payload;
        if (!db.prepare(`UPDATE dsh_work_request_mandates SET revoked_at=?,version=version+1
          WHERE owner_id=? AND project_id=? AND request_id=? AND revoked_at IS NULL`).run(now, ownerId, projectId, requestId).changes) {
          return deny('dsh_work_request_mandate_not_found');
        }
        const dispatch = db.prepare(`SELECT d.id,d.task_id,d.state FROM work_requests w JOIN dispatches d ON d.task_id=w.task_id
          WHERE w.owner_id=? AND w.project_id=? AND w.id=? AND d.state IN ('queued','claimed','running')`).get(ownerId, projectId, requestId);
        if (dispatch?.state === 'running') this.requestDshStops(scope, null, 'work_request_mandate_revoked', now, String(dispatch.task_id));
        else if (dispatch) this.cancelQueued(scope, String(dispatch.id), String(dispatch.task_id), 'work_request_mandate_revoked', now);
        this.recordEvent(scope, 'work_request.mandate_revoked', requestId, {}, now);
        break;
      }
      case 'RegisterLocalService': {
        const { serviceId, goalId, verifyProcess } = command.payload;
        if (project.state !== 'active') return deny('project_not_active');
        if (!this.goals(scope).some(goal => goal.id === goalId && !goal.achieved)) return deny('deployment_goal_unavailable');
        const port = verifyProcess && this.healthProbe?.ownerId === ownerId ? this.healthProbe.port : null;
        if (verifyProcess && port === null) return deny('deployment_probe_unavailable');
        if (!db.prepare(`INSERT INTO managed_local_services (owner_id,project_id,id,goal_id,health_probe_port)
          VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING`).run(ownerId, projectId, serviceId, goalId, port).changes) return deny('local_service_exists');
        break;
      }
      case 'RegisterLocalRelease': {
        const { serviceId, releaseId, content } = command.payload;
        if (project.state !== 'active') return deny('project_not_active');
        if (!db.prepare('SELECT 1 FROM managed_local_services WHERE owner_id=? AND project_id=? AND id=?')
          .get(ownerId, projectId, serviceId)) return deny('local_service_not_found');
        if (!db.prepare('INSERT INTO local_releases VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING')
          .run(ownerId, projectId, serviceId, releaseId, content, manifestDigest(content)).changes) return deny('local_release_exists');
        break;
      }
      case 'ProposeLocalDeployment': {
        const data = command.payload;
        if (project.state !== 'active') return deny('project_not_active');
        if (data.expiresAt <= now) return deny('deployment_expired');
        const release = db.prepare(`SELECT r.digest,s.goal_id,s.current_deployment_id,s.health_probe_port FROM local_releases r JOIN managed_local_services s
          ON s.owner_id=r.owner_id AND s.project_id=r.project_id AND s.id=r.service_id
          WHERE r.owner_id=? AND r.project_id=? AND r.service_id=? AND r.id=?`).get(ownerId, projectId, data.serviceId, data.releaseId);
        if (!release) return deny('local_release_not_found');
        const goal = this.goals(scope).find(candidate => candidate.id === release.goal_id && !candidate.achieved);
        const responsibility = this.responsibility(scope);
        if (!goal || !responsibility) return deny('deployment_goal_unavailable');
        const current = release.current_deployment_id === null ? undefined : localDeployment(db, scope, 'id', String(release.current_deployment_id));
        if (current?.release_id === data.releaseId) return deny('deployment_release_already_current');
        if (data.rollbackOf && (!current || current.id !== data.rollbackOf || !db.prepare(`SELECT 1 FROM local_deployments
          WHERE owner_id=? AND project_id=? AND service_id=? AND release_id=? AND evaluation_id IS NOT NULL`)
          .get(ownerId, projectId, data.serviceId, data.releaseId))) return deny('deployment_rollback_not_verified');
        const digest = manifestDigest(JSON.stringify({ scope, data, releaseDigest: release.digest, base: release.current_deployment_id,
          goalId: goal.id, goalVersion: goal.version, charterRevision: responsibility.charterRevision,
          ...(release.health_probe_port === null ? { runbook: localDeploymentRunbook }
            : { runbook: localHealthDeploymentRunbook, healthProbePort: release.health_probe_port }) }));
        if (!db.prepare(`INSERT INTO local_deployments (owner_id,project_id,id,service_id,release_id,previous_deployment_id,
          rollback_of,digest,expires_at,goal_version,charter_revision) VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
          .run(ownerId, projectId, data.deploymentId, data.serviceId, data.releaseId, release.current_deployment_id, data.rollbackOf ?? null,
            digest, data.expiresAt, goal.version, responsibility.charterRevision).changes) return deny('deployment_exists');
        break;
      }
      case 'ApproveLocalDeployment': {
        if (project.state !== 'active') return deny('project_not_active');
        const deployment = localDeployment(db, scope, 'id', command.payload.deploymentId);
        if (!deployment || deployment.task_id) return deny('deployment_not_approvable');
        if (!this.deploymentProbeAvailable(scope, deployment)) return deny('deployment_probe_unavailable');
        if (deployment.digest !== command.payload.digest) return deny('deployment_digest_mismatch');
        if (deployment.expires_at <= now || deployment.current_deployment_id !== deployment.previous_deployment_id) return deny('deployment_intent_stale');
        const goal = this.goals(scope).find(candidate => candidate.id === deployment.goal_id && !candidate.achieved);
        if (goal?.version !== deployment.goal_version || this.responsibility(scope)?.charterRevision !== deployment.charter_revision) {
          return deny('deployment_intent_stale');
        }
        if (db.prepare(`SELECT 1 FROM local_deployments x JOIN tasks t ON t.id=x.task_id
          WHERE x.owner_id=? AND x.project_id=? AND x.service_id=? AND t.state IN ('queued','running','verifying','unknown') LIMIT 1`)
          .get(ownerId, projectId, deployment.service_id)) return deny('deployment_service_busy');
        if (!localProjectGrant(db, scope, this.localNode(now), now).slots) return deny('local_node_grant_required');
        if (!this.hasBudget(scope, deploymentUnits)) return deny('budget_unavailable');
        const { taskId } = this.enqueue(scope, goal, { goalId: goal.id, instruction: deployment.content,
          justification: 'Owner approved the exact local deployment manifest', units: deploymentUnits },
        { kind: 'localDeployment', request: deploymentRequest(deployment) }, 0, now, command.commandId, 0);
        db.prepare('UPDATE local_deployments SET task_id=? WHERE owner_id=? AND project_id=? AND id=?')
          .run(taskId, ownerId, projectId, deployment.id);
        break;
      }
      case 'RecheckLocalDeployment': {
        const updated = db.prepare(`UPDATE local_deployment_checks SET pending=1 WHERE pending=0 AND evidence_hash IS NULL
          AND dispatch_id IN (SELECT d.id FROM dispatches d JOIN local_deployments x ON x.task_id=d.task_id
            WHERE x.owner_id=? AND x.project_id=? AND x.id=?)`).run(ownerId, projectId, command.payload.deploymentId);
        if (!updated.changes) return deny('deployment_recheck_unavailable');
        break;
      }
      case 'RecordFinanceReceipt':
      case 'RecordSharedFinanceReceipt': {
        if (project.state === 'draft') return deny('project_not_activated');
        const receipt = command.type === 'RecordFinanceReceipt' ? command.payload : { ...command.payload, kind: 'direct_cost' as const };
        const result = recordFinanceReceipt(db, scope, receipt, now);
        if (result.state === 'denied') return deny(result.reason);
        if (result.state === 'duplicate') {
          return { verdict: 'allow', reason: 'finance_receipt_already_recorded', entityVersion: project.version, unchanged: true };
        }
        for (const affectedProjectId of result.projectIds) {
          this.recordEvent({ ownerId, projectId: affectedProjectId }, 'finance.receipt_recorded', command.commandId,
            { sequence: result.sequence, ...('codexUsage' in receipt && receipt.codexUsage ? { codexUsage: receipt.codexUsage } : {}) }, now);
        }
        return { verdict: 'allow', reason: 'finance_receipt_recorded', entityVersion: project.version, unchanged: true };
      }
      case 'DecideCommitment': {
        const { commitmentId, disposition, reason } = command.payload;
        const decided = db.prepare(`INSERT INTO commitment_dispositions (owner_id,project_id,commitment_id,disposition,reason,decided_at)
          SELECT owner_id,project_id,id,?,?,? FROM open_commitments WHERE owner_id=? AND project_id=? AND id=?`)
          .run(disposition, reason, now, ownerId, projectId, commitmentId).changes;
        if (!decided) {
          return deny(db.prepare('SELECT 1 FROM commitments WHERE owner_id=? AND project_id=? AND id=?')
            .get(ownerId, projectId, commitmentId) ? 'commitment_already_terminal' : 'commitment_not_found');
        }
        for (const row of db.prepare(`SELECT d.id,d.task_id,d.state FROM dispatches d JOIN commitment_task_bindings b
          ON b.owner_id=d.owner_id AND b.project_id=d.project_id AND b.task_id=d.task_id
          WHERE b.owner_id=? AND b.project_id=? AND b.commitment_id=? AND d.state IN ('queued','claimed','running')`)
          .all(ownerId, projectId, commitmentId)) {
          if (row.state === 'running') this.requestDshStops(scope, null, 'commitment_closed', now, String(row.task_id));
          else this.cancelQueued(scope, String(row.id), String(row.task_id), 'commitment_closed', now);
        }
        this.recordEvent(scope, 'commitment.decided', commitmentId, { disposition, reason }, now);
        break;
      }
      case 'BeginResponsibilityTransfer': {
        const { transferId, targetEmployeeId, acceptanceDigest, expiresAt } = command.payload;
        const responsibility = this.responsibility(scope);
        if (!responsibility || targetEmployeeId === responsibility.employeeId || expiresAt <= now) return deny('invalid_responsibility_transfer');
        const employee = db.prepare('SELECT owner_id FROM employees WHERE id=?').get(targetEmployeeId);
        if (employee && employee.owner_id !== ownerId) return deny('invalid_responsibility_transfer');
        if (!db.prepare(`INSERT INTO responsibility_transfers VALUES (?,?,?,?,?,?,?,?,?,'pending',NULL)
          ON CONFLICT DO NOTHING`).run(ownerId, projectId, transferId, responsibility.employeeId, targetEmployeeId,
          responsibility.generation + 1, acceptanceDigest, now, expiresAt).changes) return deny('invalid_responsibility_transfer');
        db.prepare('UPDATE responsibilities SET generation=generation+1,updated_at=? WHERE owner_id=? AND project_id=?')
          .run(now, ownerId, projectId);
        db.prepare('UPDATE wakeups SET claim_expires_at=? WHERE owner_id=? AND project_id=? AND claim_token IS NOT NULL')
          .run(now, ownerId, projectId);
        this.cancelQueuedForGoal(scope, null, 'responsibility_transfer_started', now);
        this.requestDshStops(scope, null, 'responsibility_transfer_started', now);
        this.recordEvent(scope, 'responsibility.transfer_started', transferId, {
          fromEmployeeId: responsibility.employeeId, targetEmployeeId, generation: responsibility.generation + 1,
        }, now);
        break;
      }
      case 'CancelResponsibilityTransfer':
        if (!db.prepare(`UPDATE responsibility_transfers SET state='cancelled',resolved_at=?
          WHERE owner_id=? AND project_id=? AND id=? AND state='pending'`)
          .run(now, ownerId, projectId, command.payload.transferId).changes) return deny('responsibility_transfer_not_pending');
        this.recordEvent(scope, 'responsibility.transfer_cancelled', command.payload.transferId, {}, now);
        break;
      case 'ActivateCharter':
        if (projectDepartment(db, scope)?.stoppedAt != null) return deny('project_stopped');
        if (project.state === 'paused') return deny('project_paused');
        this.activateCharter(scope, command.payload, now);
        this.clearPlanningFailure(scope);
        break;
      case 'RetryPlanning':
        if (project.state !== 'active') return deny('project_not_active');
        if (!this.clearPlanningFailure(scope)) return deny('planning_not_failed');
        break;
      case 'ConfigureLocalPlanner': {
        if (project.state === 'draft') return deny('project_not_activated');
        const { model, maxCallsPerDay, expiresAt } = command.payload;
        if (expiresAt <= now) return deny('local_planner_grant_expired');
        db.prepare(`INSERT INTO local_planner_grants VALUES (?,?,?,?,?,NULL,1)
          ON CONFLICT(owner_id,project_id) DO UPDATE SET model=excluded.model,max_calls_per_day=excluded.max_calls_per_day,
            expires_at=excluded.expires_at,revoked_at=NULL,version=local_planner_grants.version+1`)
          .run(ownerId, projectId, model, maxCallsPerDay, expiresAt);
        this.clearPlanningFailure(scope);
        this.recordEvent(scope, 'planning.model_grant_set', command.commandId, command.payload, now);
        break;
      }
      case 'RevokeLocalPlanner':
        if (!db.prepare(`UPDATE local_planner_grants SET revoked_at=?,version=version+1
          WHERE owner_id=? AND project_id=? AND revoked_at IS NULL`).run(now, ownerId, projectId).changes) {
          return deny('local_planner_grant_not_found');
        }
        break;
      case 'SetGoal': {
        const goal = command.payload;
        const previous = this.goals(scope).find(item => item.id === goal.goalId);
        const kind = goal.kind ?? previous?.kind ?? 'achievement';
        if (goal.recurrence && !supportsRecurrence(kind)) return deny('goal_kind_has_no_cadence');
        const cadence = goal.recurrence ? { periodMs: goal.recurrence.periodMs, deliverable: goal.target }
          : previous && supportsRecurrence(kind) ? priorCadence(db, scope, previous) : undefined;
        if (cadence && !this.responsibility(scope)) return deny('recurrence_requires_active_charter');
        if (cadence && timeAfter(now, cadence.periodMs) <= now) return deny('invalid_commitment_window');
        this.setGoal(scope, goal, now);
        this.clearPlanningFailure(scope);
        if (cadence) initializeCadence(db, scope, { id: goal.goalId, version: (previous?.version ?? 0) + 1 }, cadence, now);
        this.cancelQueuedForGoal(scope, goal.goalId, 'goal_changed', now);
        break;
      }
      case 'VerifyOutcome': {
        const { goalId, outcomeId } = command.payload;
        const goal = this.goals(scope).find(item => item.id === goalId);
        if (!goal) return deny('goal_not_found');
        if (goal.kind !== 'achievement') return deny('goal_kind_requires_ongoing_review');
        if (goal.achieved) return deny('goal_already_achieved');
        const valid = db.prepare(`SELECT 1 FROM outcomes WHERE id=? AND owner_id=? AND project_id=? AND goal_id=? AND goal_version=?`)
          .get(outcomeId, ownerId, projectId, goalId, goal.version);
        if (!valid) return deny('no_matching_outcome');
        db.prepare('INSERT INTO goal_achievements VALUES (?, ?, ?, ?, ?, ?)')
          .run(ownerId, projectId, goalId, goal.version, outcomeId, now);
        break;
      }
      case 'AuthorizeFixtureExperiment': {
        if (project.state !== 'active') return deny('project_not_active');
        const { experimentId, goalId, endsAt, guardrail } = command.payload;
        const goal = this.goals(scope).find(item => item.id === goalId);
        const responsibility = this.responsibility(scope);
        if (!goal || goal.achieved || !responsibility) return deny('experiment_goal_unavailable');
        if (endsAt <= now || !Number.isSafeInteger(endsAt + guardrail.windowMs)) return deny('invalid_experiment_window');
        const digest = authorizeExperiment(db, scope, command.payload, goal.version, responsibility.charterRevision, now);
        if (!digest) return deny('experiment_already_authorized');
        this.recordEvent(scope, 'experiment.authorized', experimentId, { designDigest: digest }, now);
        break;
      }
      case 'StopFixtureExperiment': {
        const { experimentId, reason } = command.payload;
        if (!this.stopExperiment(scope, experimentId, 'owner', now, { reason })) return deny('experiment_not_active');
        break;
      }
      case 'AssessFixtureExperiment': {
        const { experimentId, expectedRevision } = command.payload;
        const assessed = assessExperiment(db, scope, experimentId, expectedRevision, now);
        if ('reason' in assessed && assessed.reason) return deny(assessed.reason);
        if ('revision' in assessed) {
          this.recordEvent(scope, 'experiment.assessed', experimentId, { revision: assessed.revision, digest: assessed.digest }, now);
        }
        return { verdict: 'allow', reason: 'revision' in assessed ? 'experiment_assessed' : 'experiment_assessment_unchanged',
          entityVersion: project.version, unchanged: true };
      }
      case 'RecordPublicationEngagement':
      case 'DiagnosePublicationReach': {
        const recorded = command.type === 'RecordPublicationEngagement';
        const result = recorded ? recordPublicationEngagement(db, scope, command.payload, now)
          : diagnosePublicationReach(db, scope, command.payload, now);
        if ('reason' in result && result.reason) return deny(result.reason);
        if ('revision' in result) {
          this.recordEvent(scope, recorded ? 'publication.engagement_recorded' : 'publication.reach_diagnosed',
            command.payload.commitmentId, { revision: result.revision }, now);
        }
        return { verdict: 'allow', reason: 'revision' in result ? 'publication_reach_evidence_recorded' : 'publication_reach_unchanged',
          entityVersion: project.version, unchanged: true };
      }
      case 'ProposeFixturePublication': {
        if (project.state !== 'active') return deny('project_not_active');
        const reason = this.proposePublication(scope, command.payload, now);
        if (reason) return deny(reason);
        break;
      }
      case 'ApproveFixturePublication': {
        if (project.state !== 'active') return deny('project_not_active');
        const reason = this.approvePublication(scope, command.payload, command.commandId, now);
        if (reason) return deny(reason);
        break;
      }
      case 'CancelFixturePublication':
      case 'ReplaceFixturePublication': {
        const { publicationId } = command.payload;
        const publication = this.publication(scope, 'id', publicationId);
        if (!publication || (publication.state !== 'proposed' && publication.state !== 'authorized')) {
          return deny('publication_not_cancellable');
        }
        const dispatch = publication.state === 'authorized' ? db.prepare(`SELECT d.id, d.task_id FROM dispatches d JOIN publications p ON p.task_id=d.task_id
          WHERE p.owner_id=? AND p.project_id=? AND p.id=? AND d.state IN ('queued','claimed')`)
          .get(ownerId, projectId, publicationId) : undefined;
        if (publication.state === 'authorized' && !dispatch) return deny('publication_not_cancellable');
        const replacing = command.type === 'ReplaceFixturePublication';
        if (replacing) {
          if (project.state !== 'active') return deny('project_not_active');
          const { replacementId, revisionId, content, expiresAt } = command.payload;
          if (createHash('sha256').update(content).digest('hex') === publication.revision_digest) {
            return deny('publication_content_unchanged');
          }
          const reason = this.proposePublication(scope, {
            publicationId: replacementId, revisionId, content, expiresAt, goalId: publication.goal_id,
            channelId: publication.channel_id, windows: JSON.parse(publication.windows) as MeasurementWindow[],
            experimentId: publication.experiment_id ?? undefined,
          }, now);
          if (reason) return deny(reason);
          this.recordEvent(scope, 'publication.replaced', publicationId, { replacementId, revisionId }, now);
        }
        if (dispatch) {
          this.cancelQueued(scope, String(dispatch.id), String(dispatch.task_id),
            replacing ? 'publication_replaced' : 'publication_cancelled', now);
        } else {
          this.setPublicationState(scope, publicationId, 'cancelled');
        }
        break;
      }
      case 'RecheckFixturePublication': {
        const { publicationId } = command.payload;
        const queued = db.prepare(`UPDATE fixture_publication_reconciliation AS q
          SET due_at=?, check_limit=checks+?, last_reason=NULL
          WHERE owner_id=? AND project_id=? AND q.due_at IS NULL AND q.evidence_hash IS NULL
            AND EXISTS (SELECT 1 FROM dispatches d JOIN publications p ON p.task_id=d.task_id
              WHERE d.id=q.dispatch_id AND d.state IN ('unknown','succeeded') AND p.id=? AND p.state='unknown')`)
          .run(now, publicationRecheckDelays.length + 1, ownerId, projectId, publicationId);
        if (!queued.changes) return deny('publication_recheck_unavailable');
        break;
      }
      case 'RecordFixtureMetricRevision': {
        const revision = reviseMeasuredFixture(db, scope, command.payload, now);
        if (revision.state === 'denied') return deny(revision.reason);
        if (revision.state === 'duplicate') {
          return { verdict: 'allow', reason: 'metric_revision_already_recorded', entityVersion: project.version, unchanged: true };
        }
        this.recordEvent(scope, 'measurement.report_corrected', command.payload.commitmentId, {
          reportId: revision.reportId, supersedesReportId: revision.supersedesReportId, sourceRevision: command.payload.sourceRevision,
        }, now);
        const experimentId = experimentTriggeredByReading(db, scope, command.payload);
        if (experimentId) {
          const { commitmentId, publicationId, sourceRevision, evidenceDigest, reading } = command.payload;
          this.stopExperiment(scope, experimentId, 'guardrail', now,
            { commitmentId, publicationId, sourceRevision, evidenceDigest, reading, reportId: revision.reportId });
        }
        break;
      }
      case 'SetBudget':
        this.setBudget(scope, command.payload.units);
        break;
      case 'GrantLocalNode': {
        if (project.state === 'draft') return deny('project_not_activated');
        const { maxSlots, expiresAt } = command.payload;
        if (expiresAt <= now) return deny('local_node_grant_expired');
        const grant = db.prepare(`INSERT INTO local_node_grants VALUES (?,?,?,?,NULL,1)
          ON CONFLICT(owner_id,project_id) DO UPDATE SET max_slots=excluded.max_slots,expires_at=excluded.expires_at,
            revoked_at=NULL,version=local_node_grants.version+1 RETURNING version`).get(ownerId, projectId, maxSlots, expiresAt);
        this.recordEvent(scope, 'local_node.granted', command.commandId, { nodeId: localFixtureNodeId,
          grantVersion: grant!.version, maxSlots, expiresAt }, now);
        this.requestDshStops(scope, null, 'local_node_grant_changed', now);
        break;
      }
      case 'RevokeLocalNode': {
        const grant = db.prepare(`INSERT INTO local_node_grants VALUES (?,?,1,?,?,1)
          ON CONFLICT(owner_id,project_id) DO UPDATE SET revoked_at=excluded.revoked_at,version=local_node_grants.version+1
          WHERE local_node_grants.revoked_at IS NULL RETURNING version`).get(ownerId, projectId, now, now);
        if (!grant) return deny('local_node_grant_already_revoked');
        this.recordEvent(scope, 'local_node.revoked', command.commandId, { nodeId: localFixtureNodeId,
          grantVersion: grant.version }, now);
        this.cancelQueuedForGoal(scope, null, 'local_node_grant_revoked', now);
        this.requestDshStops(scope, null, 'local_node_grant_revoked', now);
        break;
      }
      case 'UpdatePriority':
        db.prepare('UPDATE projects SET priority=? WHERE owner_id=? AND id=?')
          .run(command.payload.priority, ownerId, projectId);
        break;
      case 'GrantMandate': {
        const mandate = command.payload;
        if (mandate.expiresAt <= now) return deny('mandate_expired');
        const target = this.goals(scope).find(item => item.id === mandate.goalId);
        if (!target) return deny('goal_not_found');
        if (mandate.action !== (target.criteria.kind === 'dshText' ? dshTextAction : fixtureAction)) return deny('mandate_action_mismatch');
        db.prepare(`INSERT INTO mandates VALUES (?, ?, ?, ?, ?, ?, NULL, 1)
          ON CONFLICT(owner_id, project_id, goal_id) DO UPDATE SET action=excluded.action, max_units=excluded.max_units,
            expires_at=excluded.expires_at, revoked_at=NULL, version=mandates.version+1`)
          .run(ownerId, projectId, mandate.goalId, mandate.action, mandate.maxUnits, mandate.expiresAt);
        this.cancelQueuedForGoal(scope, mandate.goalId, 'mandate_changed', now, true);
        this.requestDshStops(scope, mandate.goalId, 'mandate_changed', now);
        break;
      }
      case 'RevokeMandate':
        if (!db.prepare(`UPDATE mandates SET revoked_at=?, version=version+1
          WHERE owner_id=? AND project_id=? AND goal_id=? AND revoked_at IS NULL`)
          .run(now, ownerId, projectId, command.payload.goalId).changes) return deny('active_mandate_not_found');
        this.cancelQueuedForGoal(scope, command.payload.goalId, 'mandate_revoked', now, true);
        this.requestDshStops(scope, command.payload.goalId, 'mandate_revoked', now);
        break;
      case 'GrantFixtureSource':
        if (project.state === 'draft') return deny('project_not_activated');
        if (githubReleaseSource(db, ownerId, command.payload.sourceId)) return deny('source_identity_in_use');
        setFixtureSourceGrant(db, scope, command.payload.sourceId, command.payload.maxAgeMs);
        break;
      case 'ConfigureGitHubReleaseSource':
        if (project.state === 'draft') return deny('project_not_activated');
        if (!configureGitHubReleaseSource(db, scope, command.payload, now)) return deny('source_identity_in_use');
        break;
      case 'RevokeGitHubReleaseSource': {
        const { sourceId } = command.payload;
        if (!db.prepare(`UPDATE github_release_sources SET health='revoked',claim_token=NULL,claim_expires_at=NULL
          WHERE owner_id=? AND source_id=? AND project_id=? AND health<>'revoked'`).run(ownerId, sourceId, projectId).changes) {
          return deny('source_grant_not_found');
        }
        revokeFixtureSourceGrant(db, scope, sourceId);
        this.cancelPlansUsingSource(scope, sourceId, 'source_grant_revoked', now);
        break;
      }
      case 'RebaselineGitHubReleaseSource': {
        const { sourceId } = command.payload;
        if (!db.prepare(`UPDATE github_release_sources SET baseline_pending=1,etag=NULL,next_poll_at=?,
          claim_token=NULL,claim_expires_at=NULL WHERE owner_id=? AND source_id=? AND project_id=? AND health<>'revoked'
          AND EXISTS (SELECT 1 FROM fixture_sources s WHERE s.owner_id=? AND s.id=? AND s.highest_sequence>s.cursor)`)
          .run(now, ownerId, sourceId, projectId, ownerId, sourceId).changes) return deny('source_gap_not_found');
        db.prepare(`UPDATE fixture_source_grants SET start_after=(SELECT cursor FROM fixture_sources WHERE owner_id=? AND id=?)
          WHERE owner_id=? AND source_id=? AND project_id=?`).run(ownerId, sourceId, ownerId, sourceId, projectId);
        this.cancelPlansUsingSource(scope, sourceId, 'source_rebaselined', now);
        break;
      }
      case 'RecordProjectMemory': {
        const error = recordProjectMemory(db, scope, command.payload, now);
        if (error) return deny(error);
        const { memoryId, kind, observedAt, validUntil, evidenceDigest, supersedesId } = command.payload;
        this.recordEvent(scope, 'memory.recorded', memoryId, { kind, observedAt, validUntil, evidenceDigest, supersedesId }, now);
        break;
      }
      case 'WithdrawProjectMemory': {
        const { memoryId } = command.payload;
        if (!withdrawProjectMemory(db, scope, memoryId, now)) return deny('memory_not_available');
        this.recordEvent(scope, 'memory.withdrawn', memoryId, {}, now);
        break;
      }
      case 'RecordExperienceCandidate': {
        const error = recordExperienceCandidate(db, scope, command.payload, now);
        if (error) return deny(error);
        const { memoryId, sourceOutcomeId } = command.payload;
        this.recordEvent(scope, 'experience.recorded', memoryId, { sourceOutcomeId }, now);
        break;
      }
      case 'ReviewExperienceCandidate': {
        const error = reviewExperienceCandidate(db, scope, command.payload, now);
        if (error) return deny(error);
        const { memoryId, evaluationId, verdict, countercheckDigest } = command.payload;
        this.recordEvent(scope, 'experience.reviewed', memoryId, { evaluationId, verdict, countercheckDigest }, now);
        break;
      }
      case 'ReconcileDshDispatch':
      case 'ReconcileCodexDispatch':
      case 'ReconcileClaudeDispatch': {
        const { dispatchId, operationId, evidenceDigest, finding } = command.payload;
        const adapter = command.type === 'ReconcileDshDispatch' ? 'dsh' : command.type === 'ReconcileCodexDispatch' ? 'codex' : 'claude';
        const target = db.prepare(`SELECT 1 FROM dispatches d JOIN tasks t ON t.id=d.task_id
          WHERE d.owner_id=? AND d.project_id=? AND d.id=? AND d.operation_id=?
            AND d.state='unknown' AND json_extract(t.criteria,'$.kind')=?`)
          .get(ownerId, projectId, dispatchId, operationId, adapter + 'Text');
        if (!target) return deny(`unknown_${adapter}_dispatch_not_found`);
        if (finding.kind === 'process_stopped') {
          if (localPlacement(db, scope, dispatchId)?.state !== 'release_pending') {
            return deny(`${adapter}_capacity_not_pending`);
          }
          setLocalPlacementState(db, scope, dispatchId, 'released', now);
          if (executionAttempt(db,ownerId,operationId))
            recordExecution(db,ownerId,operationId,{kind:'stopped',evidenceRef:evidenceDigest,now});
        } else {
          const reservation = db.prepare(`UPDATE reservations SET state='settled',used=?
            WHERE owner_id=? AND project_id=? AND dispatch_id=? AND state='pending_reconciliation' RETURNING amount`)
            .get(finding.usedUnits, ownerId, projectId, dispatchId);
          if (!reservation) return deny('dsh_usage_not_pending');
          if (finding.usedUnits < Number(reservation.amount)) this.wakePortfolioPeers(scope, now);
        }
        this.recordEvent(scope, 'dispatch.owner_reconciled', dispatchId, {
          operationId, evidenceDigest, finding, source: 'owner_attestation',
        }, now);
        break;
      }
      case 'RevokeFixtureSource':
        if (githubReleaseSource(db, ownerId, command.payload.sourceId)) return deny('source_identity_in_use');
        if (!revokeFixtureSourceGrant(db, scope, command.payload.sourceId)) return deny('source_grant_not_found');
        this.cancelPlansUsingSource(scope, command.payload.sourceId, 'source_grant_revoked', now);
        break;
      case 'RecordProjectDirective': {
        const directive = command.payload;
        const invalid = validateDirective(db, scope, directive, now);
        if (invalid) return deny(invalid);
        if (directive.kind === 'pause' && project.state === 'draft') return deny('project_not_activated');
        const profile = projectDepartment(db, scope);
        if (directive.kind === 'handover' && directive.payload.department === profile?.department) return deny('department_unchanged');
        if (directive.kind === 'pause' || directive.kind === 'stop') {
          const stoppedAt = directive.kind === 'stop' ? now : null;
          const pauseUntil = directive.kind === 'pause' ? directive.expiresAt ?? null : null;
          db.prepare(`INSERT INTO project_department(owner_id,project_id,stopped_at,pause_until) VALUES (?,?,?,?)
            ON CONFLICT(owner_id,project_id) DO UPDATE SET stopped_at=excluded.stopped_at,pause_until=excluded.pause_until`)
            .run(ownerId, projectId, stoppedAt, pauseUntil);
          if (project.state === 'active') this.pauseProject(scope, now);
          if (directive.kind === 'stop') {
            this.cancelQueuedForGoal(scope, null, 'project_stopped', now);
            db.prepare('DELETE FROM wakeups WHERE owner_id=? AND project_id=?').run(ownerId, projectId);
          }
        } else if (directive.kind === 'continue') {
          db.prepare('UPDATE project_department SET stopped_at=NULL,pause_until=NULL WHERE owner_id=? AND project_id=?')
            .run(ownerId, projectId);
          if (project.state === 'paused') db.prepare("UPDATE projects SET state='active' WHERE owner_id=? AND id=?").run(ownerId, projectId);
        } else if (directive.kind === 'handover') {
          db.prepare(`INSERT INTO project_department(owner_id,project_id,department) VALUES (?,?,?)
            ON CONFLICT(owner_id,project_id) DO UPDATE SET department=excluded.department`)
            .run(ownerId, projectId, directive.payload.department);
          db.prepare('UPDATE responsibilities SET generation=generation+1, updated_at=? WHERE owner_id=? AND project_id=?')
            .run(now, ownerId, projectId);
        }
        if (directive.kind === 'stop' || directive.kind === 'handover') {
          db.prepare('UPDATE department_reports SET superseded_at=? WHERE owner_id=? AND project_id=? AND superseded_at IS NULL')
            .run(now, ownerId, projectId);
        }
        recordDirective(db, scope, command.commandId, directive, now);
        this.recordEvent(scope, 'project.directive_recorded', command.commandId, { kind: directive.kind, sourceReportId: directive.sourceReportId }, now);
        break;
      }
      case 'PauseProject':
        if (project.state !== 'active') return deny('project_not_active');
        this.pauseProject(scope, now);
        break;
      case 'ResumeProject':
        if (projectDepartment(db, scope)?.stoppedAt != null) return deny('project_stopped');
        if (project.state !== 'paused') return deny('project_not_paused');
        db.prepare('UPDATE project_department SET pause_until=NULL WHERE owner_id=? AND project_id=?').run(ownerId, projectId);
        db.prepare("UPDATE projects SET state='active' WHERE owner_id=? AND id=?").run(ownerId, projectId);
        break;
    }
    db.prepare('UPDATE projects SET version=version+1, updated_at=? WHERE owner_id=? AND id=?')
      .run(now, ownerId, projectId);
    return { verdict: 'allow', reason: 'applied', entityVersion: project.version + 1 };
  }

  private pauseProject(scope: Scope, now: number) {
    const db = this.storage.db;
    db.prepare("UPDATE projects SET state='paused' WHERE owner_id=? AND id=?").run(scope.ownerId, scope.projectId);
    db.prepare('UPDATE responsibilities SET generation=generation+1, updated_at=? WHERE owner_id=? AND project_id=?')
      .run(now, scope.ownerId, scope.projectId);
    this.requestDshStops(scope, null, 'project_paused', now);
  }

  private cancelPlansUsingSource(scope: Scope, sourceId: string, reason: string, now: number) {
    for (const row of this.storage.db.prepare(`SELECT d.id,d.task_id FROM dispatches d JOIN tasks t ON t.id=d.task_id
      WHERE d.owner_id=? AND d.project_id=? AND d.state IN ('queued','claimed') AND EXISTS (
        SELECT 1 FROM fixture_plan_observations p WHERE p.owner_id=d.owner_id AND p.project_id=d.project_id
          AND p.plan_id=t.plan_id AND p.source_id=?
      )`).all(scope.ownerId, scope.projectId, sourceId)) {
      this.cancelQueued(scope, String(row.id), String(row.task_id), reason, now);
    }
  }

  private createProject(scope: Scope, data: Extract<OwnerCommand, { type: 'CreateProject' }>['payload'], now: number) {
    this.storage.db.prepare(`INSERT INTO projects
      (owner_id, id, title, workspace, steward_id, state, version, priority, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'draft', 1, 0, ?, ?)`)
      .run(scope.ownerId, scope.projectId, data.title, data.workspace, randomUUID(), now, now);
  }

  private activateCharter(scope: Scope, data: Extract<OwnerCommand, { type: 'ActivateCharter' }>['payload'], now: number) {
    const { ownerId, projectId } = scope;
    const db = this.storage.db;
    // A newly activated project gets its responsibility from the currently
    // enabled, active Secretary. Historical is_default flags are not authority
    // to reassign work after that employee retires or changes roles.
    const roleDefault=db.prepare("SELECT employee_id,enabled FROM employee_role_defaults WHERE owner_id=? AND role='secretary'")
      .get(ownerId);
    let employeeId:string;
    if (roleDefault) {
      const active=db.prepare(`SELECT e.id FROM employees e
        JOIN employee_roles r ON r.owner_id=e.owner_id AND r.employee_id=e.id AND r.role='secretary'
        WHERE e.owner_id=? AND e.id=? AND e.status='active'`).get(ownerId,roleDefault.employee_id);
      if (!roleDefault.enabled || !active) throw new Error('active_secretary_required_for_charter');
      employeeId=String(active.id);
    } else {
      // Standalone Governance callers can bootstrap their first Owner employee.
      // Once role defaults exist, they are always authoritative.
      const active=db.prepare("SELECT id FROM employees WHERE owner_id=? AND is_default=1 AND status='active' ORDER BY created_at,id LIMIT 1")
        .get(ownerId);
      employeeId=active ? String(active.id) : randomUUID();
      if (!active) db.prepare("INSERT INTO employees(owner_id,id,created_at,is_default) VALUES (?,?,?,1)")
        .run(ownerId,employeeId,now);
    }
    db.prepare(`INSERT INTO responsibilities
      (owner_id, project_id, id, employee_id, charter_revision, generation, created_at, updated_at)
      SELECT p.owner_id, p.id, p.steward_id, ?, 1, 1, ?, ? FROM projects p
        WHERE p.owner_id=? AND p.id=?
      ON CONFLICT(owner_id, project_id) DO UPDATE SET charter_revision=responsibilities.charter_revision+1,
        generation=responsibilities.generation+1, updated_at=excluded.updated_at`).run(employeeId,now, now, ownerId, projectId);
    db.prepare(`UPDATE projects SET state='active', purpose=?, report_interval_ms=? WHERE owner_id=? AND id=?`)
      .run(data.purpose, data.reportIntervalMs, ownerId, projectId);
    scheduleProjectBrief(db, scope, data.reportIntervalMs, now);
    this.cancelQueuedForGoal(scope, null, 'charter_changed', now);
  }

  private setGoal(scope: Scope, goal: Extract<OwnerCommand, { type: 'SetGoal' }>['payload'], now: number) {
    this.storage.db.prepare(`INSERT INTO goals
      (owner_id, project_id, id, title, baseline, target, criteria, review_interval_ms, version, created_at, updated_at, kind)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
      ON CONFLICT(owner_id, project_id, id) DO UPDATE SET title=excluded.title, baseline=excluded.baseline,
        target=excluded.target, criteria=excluded.criteria, review_interval_ms=excluded.review_interval_ms,
        kind=coalesce(?, goals.kind), version=goals.version+1, updated_at=excluded.updated_at`)
      .run(scope.ownerId, scope.projectId, goal.goalId, goal.title, goal.baseline, goal.target, JSON.stringify(goal.criteria),
        goal.reviewIntervalMs, now, now, goal.kind ?? 'achievement', goal.kind ?? null);
  }

  private setBudget(scope: Scope, units: number) {
    this.storage.db.prepare(`INSERT INTO budget_accounts VALUES (?, ?, ?)
      ON CONFLICT(owner_id, project_id) DO UPDATE SET limit_units=excluded.limit_units`)
      .run(scope.ownerId, scope.projectId, units);
  }

  private recordEvent({ ownerId, projectId }: Scope, type: string, correlationId: string, payload: unknown, now: number) {
    this.storage.db.prepare(`INSERT INTO outbox
      (event_id, owner_id, project_id, type, occurred_at, correlation_id, payload) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), ownerId, projectId, type, now, correlationId, JSON.stringify(payload));
  }

  private wake({ ownerId, projectId }: Scope, dueAt: number, reason: string) {
    const db = this.storage.db;
    if (projectDepartment(db, { ownerId, projectId })?.stoppedAt != null) return;
    const current = db.prepare('SELECT reasons FROM wakeups WHERE owner_id=? AND project_id=? AND pending=1')
      .get(ownerId, projectId);
    const reasons = current ? JSON.parse(String(current.reasons)) as string[] : [];
    if (!reasons.includes(reason)) reasons.push(reason);
    db.prepare(`INSERT INTO wakeups (owner_id, project_id, generation, due_at, reasons) VALUES (?, ?, 1, ?, ?)
      ON CONFLICT(owner_id, project_id) DO UPDATE SET generation=wakeups.generation+1,
        due_at=CASE WHEN wakeups.pending=1 THEN min(wakeups.due_at, excluded.due_at) ELSE excluded.due_at END,
        reasons=excluded.reasons, pending=1`)
      .run(ownerId, projectId, dueAt, JSON.stringify(reasons));
  }
}

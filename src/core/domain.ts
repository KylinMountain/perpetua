import { z } from 'zod';
import { productOperationsSnapshot } from './product-operations-snapshot.js';

export const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
const title = z.string().min(1).max(160).regex(/\S/).trim();
const description = z.string().min(1).max(8_000).regex(/\S/).trim();
// A department report is the only durable record that a piece of work came back. Its summary is a card line,
// so an over-long one is cut at the boundary (with an ellipsis) instead of rejecting the whole report; the same
// applies to evidence refs, where only the first 16 are shown. PP-00010: a 1000-char schema limit turned a
// format problem into a Blocked ticket and a question back to the Owner.
export const departmentReportSummaryLimit = 1000;
export const clipDepartmentReportSummary = (text: string) =>
  text.length <= departmentReportSummaryLimit ? text : text.slice(0, departmentReportSummaryLimit - 1) + '…';
const reportSummary = z.string().min(1).max(64_000).regex(/\S/).trim().transform(clipDepartmentReportSummary);
const nat = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positive = nat.min(1);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const githubRepository = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/(?!\.{1,2}$)[a-zA-Z0-9_.-]{1,100}$/).toLowerCase();
export const fixtureAction = 'fixture.write';
export const dshTextAction = 'dsh.text';
export const fixturePublicationUnits = 1;
export const localDeploymentRunbook = 'local-manifest.v1';
export const localHealthDeploymentRunbook = 'local-manifest-health.v1';
export const planningLeaseMs = 30_000;
const goalKindSchema = z.enum(['achievement', 'maintenance', 'growth', 'research', 'recurring', 'exploratory']);

const expectedValue = z.string().min(1).max(8_000);
const workRole = z.enum(['chief_of_staff', 'product', 'engineering', 'operations', 'research', 'analytics', 'qa', 'infrastructure']);
const financeReceiptInput = z.strictObject({
  sourceId: id, receiptId: id, revision: positive, currency: z.string().regex(/^[A-Z]{3}$/), occurredAt: nat,
  evidenceDigest: sha256, reading: z.discriminatedUnion('quality', [
    z.strictObject({ quality: z.literal('known'), amountMinor: nat }), z.strictObject({ quality: z.literal('unknown') }),
  ]),
});
export const criterionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('fixtureValue'), expected: expectedValue }),
  z.strictObject({ kind: z.literal('dshText'), expected: expectedValue, prompt: description }),
]);

const goalInput = z.strictObject({
  goalId: id, title, baseline: description, target: description, criteria: criterionSchema, reviewIntervalMs: positive,
  kind: goalKindSchema.optional(),
  recurrence: z.strictObject({ periodMs: positive }).optional(),
});
const charterInput = z.strictObject({ purpose: description, reportIntervalMs: positive });
const projectInput = z.strictObject({ title, workspace: description });
const measurementWindow = z.strictObject({
  metricVersion: z.literal('fixture.receipts.v1'), windowMs: positive, dueAfterMs: nat, retryAfterMs: nat,
});
const metricReading = z.discriminatedUnion('quality', [
  z.strictObject({ quality: z.literal('known'), value: nat.max(1) }),
  z.strictObject({ quality: z.literal('unknown'), reason: z.enum(['not_available', 'source_retracted']) }),
]);
const request = z.strictObject({ commandId: id, projectId: id, version: z.literal(1) });
const existing = request.extend({ expectedVersion: positive });
// operations is 内容创作部 (the 公众号 pipeline); business is 运营部, which runs launched products.
export const department = z.enum(['engineering', 'operations', 'lab', 'business']);
const localMinute = nat.max(1439);
const reportDecision = z.strictObject({
  // Usually 2 to 4; a list the Owner should see whole (every topic candidate) may have up to 12.
  options: z.array(z.strictObject({ id, label: title, cost: title, consequence: description.max(1000) })).min(2).max(12),
  recommendedOptionId: id,
  expiresAt: positive,
  safeDefault: z.literal('defer'),
}).refine(value => new Set(value.options.map(option => option.id)).size === value.options.length
  && value.options.some(option => option.id === value.recommendedOptionId), 'invalid_decision_options');
export const departmentReportSchema = z.strictObject({
  reportId: id, department, projectId: id, factKey: id, causationId: id, createdAt: nat,
  kind: z.enum(['result', 'decision', 'blocked', 'stalled', 'risk', 'accepted', 'review']),
  urgency: z.enum(['now', 'digest']), summary: reportSummary,
  evidenceRefs: z.array(id).max(128).transform(refs => refs.slice(0, 16)), decision: reportDecision.optional(),
  productOperations: productOperationsSnapshot.optional(), productOperationsCoveredBy: id.optional(),
}).refine(report => report.kind === 'decision' ? !!report.decision : !report.decision || report.kind === 'stalled', 'invalid_report_decision');
export type DepartmentReport = z.infer<typeof departmentReportSchema>;

const directiveSource = z.strictObject({ sourceReportId: id.optional() });
export const projectDirective = z.discriminatedUnion('kind', [
  directiveSource.extend({ kind: z.literal('choose'), sourceReportId: id,
    payload: z.strictObject({ optionId: id }) }),
  directiveSource.extend({ kind: z.literal('continue'), expiresAt: positive.optional(),
    payload: z.strictObject({ constraint: description.max(1000).optional() }) }),
  directiveSource.extend({ kind: z.literal('pause'), expiresAt: positive.optional(),
    payload: z.strictObject({ condition: description.max(1000).optional() }) }),
  directiveSource.extend({ kind: z.literal('stop'), payload: z.strictObject({}) }),
  directiveSource.extend({ kind: z.literal('handover'), payload: z.strictObject({ department }) }),
]);
export const projectDirectiveRequest = existing.omit({ projectId: true }).extend({ directive: projectDirective });
export type ProjectDirective = z.infer<typeof projectDirective>;

export const workspaceFileSchema = z.strictObject({
  path: z.string().max(160).regex(/^(?!(?:\.{1,2}|\.git)(?:\/|$))[A-Za-z0-9_.-]+(?:\/(?!(?:\.{1,2}|\.git)(?:\/|$))[A-Za-z0-9_.-]+)*$/i),
  sha256,
});
const workspaceSelection = z.strictObject({
  revision: z.string().regex(/^[a-f0-9]{40}$/), files: z.array(workspaceFileSchema).min(1).max(8) });
export const workspaceSnapshotRequestSchema = workspaceSelection.extend({ repository: z.string().min(1).max(2048) });
export type WorkspaceSnapshotRequest = z.infer<typeof workspaceSnapshotRequestSchema>;
const snapshotRef = z.strictObject({ artifactRef: id, evidenceDigest: sha256 });
export type SnapshotRef = z.infer<typeof snapshotRef>;
const modelTextRequest = z.strictObject({ goalId: id, prompt: description, expectedSha256: sha256,
  expiresAt: positive, snapshot: snapshotRef.optional() });
export const ownerMessageSchema = z.strictObject({
  messageId: id, threadId: id, text: description, projectCandidates: z.array(id).max(8),
  attachmentDigests: z.array(sha256).max(8).default([]), clarifiesMessageId: id.optional(),
  intent: z.discriminatedUnion('type', [z.strictObject({ type: z.literal('PauseProject') }),
    z.strictObject({ type: z.literal('ResumeProject') }), z.strictObject({ type: z.literal('SetBudget'), units: nat }),
    z.strictObject({ type: z.literal('UpdatePriority'), priority: nat.max(3) })]).optional(),
});
export const ownerMessageConfirmationSchema = z.strictObject({ messageId: id, proposalDigest: sha256 });
export const wechatReadRequestSchema = z.strictObject({ projectId: id, accountId: id, publishedOn: z.iso.date() });
const wechatArticleSelector = z.strictObject({ publishedOn: z.iso.date(), articleId: z.string().regex(/^\d{1,24}_\d{1,8}$/) });
export function ownerMessageJsonSchema(confirmation = false) {
  return z.toJSONSchema(confirmation ? ownerMessageConfirmationSchema : ownerMessageSchema, { io: 'input', target: 'draft-2020-12' });
}
export const ownerCommandSchema = z.discriminatedUnion('type', [
  request.extend({ type: z.literal('CreateProject'), payload: projectInput }),
  request.extend({ type: z.literal('CaptureIdea'), payload: z.strictObject({ ideaId: id, text: expectedValue.regex(/\S/),
    originalText: expectedValue.optional(), messageId: id.optional(), source: z.string().trim().min(1).max(200).optional(), relatedIdeaIds: z.array(id).max(32).optional() }) }),
  request.extend({ type: z.literal('ConfirmCharter'), payload: z.strictObject({
    ideaId: id, ideaVersion: positive, reportDigest: sha256.optional(), project: projectInput, charter: charterInput, goal: goalInput,
    commitment: z.strictObject({ id, deliverable: description, dueAt: positive }),
    units: nat,
  }) }),
  existing.extend({ type: z.literal('ActivateCharter'), payload: charterInput }),
  existing.extend({ type: z.literal('SetGoal'), payload: goalInput }),
  existing.extend({ type: z.literal('RetryPlanning'), payload: z.strictObject({}) }),
  existing.extend({ type: z.literal('RequestWorkspaceSnapshot'), payload: workspaceSelection.extend({ goalId: id, expiresAt: positive }) }),
  existing.extend({ type: z.literal('RequestCodexText'), payload: modelTextRequest }),
  existing.extend({ type: z.literal('RequestClaudeText'), payload: modelTextRequest }),
  existing.extend({ type: z.literal('RecordCustomerFeedback'), payload: z.strictObject({
    feedbackId: id, sourceId: id, externalRefDigest: sha256, evidenceDigest: sha256, observedAt: nat,
    topic: z.enum(['bug', 'feature_request', 'question', 'complaint', 'refund', 'external_commitment']), summary: description.max(1000),
  }) }),
  existing.extend({ type: z.literal('ReviewCustomerFeedback'), payload: z.strictObject({
    feedbackId: id, revision: positive, disposition: z.enum(['candidate', 'parked', 'dismissed']), reason: description.max(1000),
  }) }),
  existing.extend({ type: z.literal('ProposeWorkRequest'), payload: z.strictObject({
    requestId: id, goalId: id, fromRole: workRole, toRole: workRole, deliverable: description,
    expected: expectedValue, evidenceDigest: sha256, acceptanceDigest: sha256, deadline: positive,
    maxUnits: positive, dependencies: z.array(id).max(8),
    recipientType: z.enum(['employee','team']).optional(), recipientId: id.optional(), leadEmployeeId: id.optional(),
    commitmentId: id.optional(), correlationId: id.optional(), parentRequestId: id.optional(),
  }) }),
  existing.extend({ type: z.literal('CancelWorkRequest'), payload: z.strictObject({ requestId: id, reason: description }) }),
  existing.extend({ type: z.literal('GrantDshWorkRequestMandate'), payload: z.strictObject({ requestId: id, expiresAt: positive }) }),
  existing.extend({ type: z.literal('RevokeDshWorkRequestMandate'), payload: z.strictObject({ requestId: id }) }),
  existing.extend({ type: z.literal('RegisterLocalService'), payload: z.strictObject({ serviceId: id, goalId: id,
    verifyProcess: z.boolean().optional() }) }),
  existing.extend({ type: z.literal('RegisterLocalRelease'), payload: z.strictObject({
    serviceId: id, releaseId: id, content: description,
  }) }),
  existing.extend({ type: z.literal('ProposeLocalDeployment'), payload: z.strictObject({
    deploymentId: id, serviceId: id, releaseId: id, expiresAt: positive, rollbackOf: id.optional(),
  }) }),
  existing.extend({ type: z.literal('ApproveLocalDeployment'), payload: z.strictObject({ deploymentId: id, digest: sha256 }) }),
  existing.extend({ type: z.literal('RecheckLocalDeployment'), payload: z.strictObject({ deploymentId: id }) }),
  existing.extend({ type: z.literal('ConfigureLocalPlanner'), payload: z.strictObject({
    model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/), maxCallsPerDay: positive.max(1000), expiresAt: positive,
  }) }),
  existing.extend({ type: z.literal('RevokeLocalPlanner'), payload: z.strictObject({}) }),
  existing.extend({ type: z.literal('RecordLocalPlanningAllowance'), payload: z.strictObject({
    observedAt: nat, validUntil: positive, evidenceDigest: sha256,
    reading: z.discriminatedUnion('state', [z.strictObject({ state: z.literal('known'), remainingCalls: nat }),
      z.strictObject({ state: z.literal('unknown'), conservativeCalls: nat.optional() })]),
  }) }),
  existing.extend({ type: z.literal('VerifyOutcome'), payload: z.strictObject({ goalId: id, outcomeId: id }) }),
  existing.extend({ type: z.literal('DecideCommitment'), payload: z.strictObject({
    commitmentId: id, disposition: z.enum(['waived', 'cancelled']), reason: description,
  }) }),
  existing.extend({ type: z.literal('AuthorizeFixtureExperiment'), payload: z.strictObject({
    experimentId: id, goalId: id, hypothesis: description, evidenceDigest: sha256, endsAt: positive,
    maxPublications: positive.max(100), guardrail: z.strictObject({ windowMs: positive, stopOnUnknown: z.boolean() }),
  }) }),
  existing.extend({ type: z.literal('StopFixtureExperiment'), payload: z.strictObject({ experimentId: id, reason: description }) }),
  existing.extend({ type: z.literal('AssessFixtureExperiment'), payload: z.strictObject({ experimentId: id, expectedRevision: nat }) }),
  existing.extend({ type: z.literal('RecordPublicationEngagement'), payload: z.strictObject({
    commitmentId: id, externalId: id, cohortId: id, revision: positive, observedAt: nat, evidenceDigest: sha256,
    reads: nat.nullable(), impressions: nat.nullable(), clicks: nat.nullable(),
  }) }),
  existing.extend({ type: z.literal('DiagnosePublicationReach'), payload: z.strictObject({
    commitmentId: id, baselineCommitmentIds: z.array(id).min(1).max(20), expectedRevision: nat,
  }) }),
  existing.extend({ type: z.literal('ProposeFixturePublication'), payload: z.strictObject({
    publicationId: id, goalId: id, revisionId: id, content: z.string().min(1).max(8_000).regex(/\S/), channelId: id,
    expiresAt: positive, windows: z.array(measurementWindow).min(1).max(8), experimentId: id.optional(),
  }) }),
  existing.extend({ type: z.literal('ApproveFixturePublication'), payload: z.strictObject({ publicationId: id, digest: sha256 }) }),
  existing.extend({ type: z.literal('CancelFixturePublication'), payload: z.strictObject({ publicationId: id }) }),
  existing.extend({ type: z.literal('ReplaceFixturePublication'), payload: z.strictObject({
    publicationId: id, replacementId: id, revisionId: id, expiresAt: positive,
    content: z.string().min(1).max(8_000).regex(/\S/),
  }) }),
  existing.extend({ type: z.literal('RecheckFixturePublication'), payload: z.strictObject({ publicationId: id }) }),
  existing.extend({ type: z.literal('RecordFixtureMetricRevision'), payload: z.strictObject({
    commitmentId: id, publicationId: id, externalId: id, metricVersion: z.literal('fixture.receipts.v1'),
    windowEnd: positive, observedAt: positive, sourceRevision: nat.min(2), supersedesRevision: positive,
    reading: metricReading, evidenceDigest: sha256,
  }) }),
  existing.extend({ type: z.literal('SetBudget'), payload: z.strictObject({ units: nat }) }),
  existing.extend({ type: z.literal('SetPortfolioBudget'), payload: z.strictObject({ units: nat }) }),
  existing.extend({ type: z.literal('RecordFinanceReceipt'), payload: z.strictObject({
    sourceId: id, receiptId: id, revision: positive, currency: z.string().regex(/^[A-Z]{3}$/), occurredAt: nat,
    kind: z.enum(['income', 'direct_cost', 'income_refund', 'cost_refund']), evidenceDigest: sha256,
    reading: z.discriminatedUnion('quality', [z.strictObject({ quality: z.literal('known'), amountMinor: nat }),
      z.strictObject({ quality: z.literal('unknown') })]),
    codexUsage: z.strictObject({ operationId: id, evidenceDigest: sha256 }).optional(),
  }) }),
  existing.extend({ type: z.literal('RecordSharedFinanceReceipt'), payload: financeReceiptInput.extend({
    allocations: z.array(z.strictObject({ projectId: id, amountMinor: positive })).max(100),
  }) }),
  existing.extend({ type: z.literal('UpdatePriority'), payload: z.strictObject({ priority: nat.max(3) }) }),
  existing.extend({ type: z.literal('GrantMandate'), payload: z.strictObject({
    goalId: id, action: z.enum([fixtureAction, dshTextAction]), maxUnits: positive, expiresAt: positive,
  }) }),
  existing.extend({ type: z.literal('RevokeMandate'), payload: z.strictObject({ goalId: id }) }),
  existing.extend({ type: z.literal('GrantLocalNode'), payload: z.strictObject({ maxSlots: positive.max(16), expiresAt: positive }) }),
  existing.extend({ type: z.literal('RevokeLocalNode'), payload: z.strictObject({}) }),
  existing.extend({ type: z.literal('ReconcileDshDispatch'), payload: z.strictObject({
    dispatchId: id, operationId: id, evidenceDigest: sha256,
    finding: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('process_stopped') }),
      z.strictObject({ kind: z.literal('fixture_usage_verified'), usedUnits: nat.max(1) }),
    ]),
  }) }),
  existing.extend({ type: z.literal('ReconcileCodexDispatch'), payload: z.strictObject({
    dispatchId: id, operationId: id, evidenceDigest: sha256, finding: z.strictObject({ kind: z.literal('process_stopped') }),
  }) }),
  existing.extend({ type: z.literal('ReconcileClaudeDispatch'), payload: z.strictObject({
    dispatchId: id, operationId: id, evidenceDigest: sha256, finding: z.strictObject({ kind: z.literal('process_stopped') }),
  }) }),
  existing.extend({ type: z.literal('GrantFixtureSource'), payload: z.strictObject({ sourceId: id, maxAgeMs: positive }) }),
  existing.extend({ type: z.literal('RevokeFixtureSource'), payload: z.strictObject({ sourceId: id }) }),
  existing.extend({ type: z.literal('ConfigureGitHubReleaseSource'), payload: z.strictObject({
    sourceId: id, repository: githubRepository, intervalMs: positive.min(300_000), maxAgeMs: positive,
  }) }),
  existing.extend({ type: z.literal('GrantWechatArticleRead'), payload: z.strictObject({ accountId: id }) }),
  existing.extend({ type: z.literal('RevokeWechatArticleRead'), payload: z.strictObject({ accountId: id }) }),
  existing.extend({ type: z.literal('ScheduleWechatBackfill'), payload: z.strictObject({
    backfillId: id, accountId: id, beginOn: z.iso.date(), endOn: z.iso.date(),
  }) }),
  existing.extend({ type: z.literal('ResumeWechatBackfill'), payload: z.strictObject({ backfillId: id }) }),
  existing.extend({ type: z.literal('CancelWechatBackfill'), payload: z.strictObject({ backfillId: id }) }),
  existing.extend({ type: z.literal('DiagnoseWechatArticleReach'), payload: z.strictObject({
    accountId: id, target: wechatArticleSelector, baseline: z.array(wechatArticleSelector).min(1).max(20),
    windowDays: positive.max(30), cohortEvidenceDigest: sha256, expectedRevision: nat,
  }) }),
  existing.extend({ type: z.literal('RevokeGitHubReleaseSource'), payload: z.strictObject({ sourceId: id }) }),
  existing.extend({ type: z.literal('RebaselineGitHubReleaseSource'), payload: z.strictObject({ sourceId: id }) }),
  existing.extend({ type: z.literal('RecordProjectDirective'), payload: projectDirective }),
  existing.extend({ type: z.literal('PauseProject'), payload: z.strictObject({}) }),
  existing.extend({ type: z.literal('ResumeProject'), payload: z.strictObject({}) }),
  existing.extend({ type: z.literal('BeginResponsibilityTransfer'), payload: z.strictObject({
    transferId: id, targetEmployeeId: id, acceptanceDigest: sha256, expiresAt: positive,
  }) }),
  existing.extend({ type: z.literal('CancelResponsibilityTransfer'), payload: z.strictObject({ transferId: id }) }),
  existing.extend({ type: z.literal('ConfigureOwnerAttention'), payload: z.strictObject({
    intervalMs: positive,
    dailyLimit: nat.max(100),
    maxDecisionsPerDigest: positive.max(50),
    timeZone: z.string().min(1).max(100),
    quietHours: z.strictObject({ startMinute: localMinute, endMinute: localMinute }).optional(),
    secretary: z.strictObject({ morningMinute: localMinute, eveningMinute: localMinute }).optional(),
  }) }),
  existing.extend({ type: z.literal('RecordProjectMemory'), payload: z.strictObject({
    memoryId: id, kind: z.enum(['fact', 'hypothesis']), text: description,
    observedAt: nat, validUntil: positive, evidenceDigest: sha256, supersedesId: id.optional(),
  }) }),
  existing.extend({ type: z.literal('WithdrawProjectMemory'), payload: z.strictObject({ memoryId: id }) }),
  existing.extend({ type: z.literal('RecordExperienceCandidate'), payload: z.strictObject({
    memoryId: id, sourceOutcomeId: id, text: description, validUntil: positive,
  }) }),
  existing.extend({ type: z.literal('ReviewExperienceCandidate'), payload: z.strictObject({
    memoryId: id, evaluationId: id, verdict: z.enum(['validated', 'rejected']), countercheckDigest: sha256,
  }) }),
]);

export function ownerCommandJsonSchema() {
  return z.toJSONSchema(ownerCommandSchema, { io: 'input', target: 'draft-2020-12' });
}

export const fixtureSourceEventSchema = z.strictObject({
  schemaVersion: z.literal(1),
  eventId: id,
  sequence: positive,
  observedAt: nat,
  evidenceDigest: sha256,
  text: z.string().min(1).max(8_000).regex(/\S/),
});

export function fixtureSourceEventJsonSchema() {
  return z.toJSONSchema(fixtureSourceEventSchema, { io: 'input', target: 'draft-2020-12' });
}

export type FixtureSourceEvent = z.infer<typeof fixtureSourceEventSchema>;
export type SourceObservation = {
  sourceId: string; eventId: string; sourceSequence: number; evidenceDigest: string; text: string;
  observedAt: number; capturedAt: number; freshUntil: number;
};
export type ProjectMemory = {
  memoryId: string; kind: 'fact' | 'hypothesis' | 'experience'; text: string; observedAt: number; validUntil: number; evidenceDigest: string;
  goalId: string | null; goalVersion: number | null;
};
export type OwnerCommand = z.infer<typeof ownerCommandSchema>;
export type Criterion = z.infer<typeof criterionSchema>;
export type MeasurementWindow = z.infer<typeof measurementWindow>;
export type PublicationReceipt = { channelId: string; revisionDigest: string; externalId: string; publishedAt: number };
export type MeasurementRequest = PublicationReceipt & { windowEnd: number; metricVersion: 'fixture.receipts.v1' };
export type MetricReceipt = MeasurementRequest & { value: 1; observedAt: number };
export type LocalDeploymentRequest = {
  deploymentId: string; serviceId: string; releaseId: string; releaseDigest: string; previousDeploymentId: string | null;
  runbook: typeof localDeploymentRunbook | typeof localHealthDeploymentRunbook;
  healthProbePort?: number;
};
export type TaskCriterion = Criterion | { kind: 'fixturePublication'; channelId: string; revisionDigest: string }
  | { kind: 'fixtureMeasurement'; request: MeasurementRequest }
  | { kind: 'localDeployment'; request: LocalDeploymentRequest }
  | { kind: 'workspaceSnapshot'; request: WorkspaceSnapshotRequest; charterRevision: number; expiresAt: number }
  | (({ kind: 'codexText' } | { kind: 'claudeText' }) & {
    expectedSha256: string; charterRevision: number; expiresAt: number; snapshot?: SnapshotRef;
  })
  | { kind: 'fixtureWorkRequest'; requestId: string; expected: string }
  | (Extract<Criterion, { kind: 'dshText' }> & { workRequestId: string })
  | { kind: 'fixtureCommitment'; expected: string; commitmentId: string }
  | (Extract<Criterion, { kind: 'dshText' }> & { commitmentId: string });
export type FixtureTaskKind = TaskCriterion['kind'];
export type Clock = { now(): number };

export type Decision = {
  decisionId: string;
  verdict: 'allow' | 'deny';
  reason: string;
  entityVersion: number | null;
};

export type Project = {
  ownerId: string;
  id: string;
  title: string;
  workspace: string;
  stewardId: string;
  state: 'draft' | 'active' | 'paused';
  version: number;
  priority: number;
  purpose: string | null;
  reportIntervalMs: number | null;
};

export type Goal = {
  id: string;
  title: string;
  baseline: string;
  target: string;
  criteria: Criterion;
  reviewIntervalMs: number;
  version: number;
  kind: z.infer<typeof goalKindSchema>;
  achieved: boolean;
  commitmentId?: string;
};

export type ProjectScope = { ownerId: string; projectId: string };

export type PlanningInput = ProjectScope & {
  token: string;
  generation: number;
  project: Project;
  goals: Goal[];
  reasons: string[];
  observations: SourceObservation[];
  memories: ProjectMemory[];
  authorizedGoalIds: string[];
  planningDeferred: boolean;
  responsibility: { id: string; employeeId: string; generation: number };
};

const planSchema = z.strictObject({
  goalId: id, instruction: expectedValue.regex(/\S/), justification: expectedValue.regex(/\S/), units: positive,
});
export const planningResultSchema = z.union([planSchema, z.strictObject({ wait: description.max(160) })]);
export type Plan = z.infer<typeof planSchema>;

export type ModelTextKind = 'codexText' | 'claudeText';
export function isModelText(kind: unknown): kind is ModelTextKind { return kind === 'codexText' || kind === 'claudeText'; }
export type Execution = ProjectScope & {
  dispatchId: string;
  operationId: string;
  epoch: number;
  leaseOwner: string;
  placement: { nodeId: string; capabilityVersion: string };
  dshText?: true;
  codexText?: true;
  claudeText?: true;
  modelSnapshot?: SnapshotRef;
  instruction: string;
  publication?: { channelId: string; revisionDigest: string };
  measurement?: MeasurementRequest;
  deployment?: LocalDeploymentRequest;
  workspaceSnapshot?: WorkspaceSnapshotRequest;
};

export type ExecutionResult =
  | { state: 'succeeded'; used: number; artifactRef: string }
  | { state: 'snapshot_rejected' }
  | { state: 'unknown'; localStopped?: true };

export type VerificationInput = ProjectScope & {
  taskId: string;
  dispatchId: string;
  artifactRef: string;
  criteria: TaskCriterion;
};

export type PublicationReconciliation = VerificationInput & { checks: number; checkDueAt: number };

type ModelTextUsage = { input_tokens: number; output_tokens: number; cached_input_tokens: number };
export type VerificationResult =
  | { verdict: 'accepted'; evidenceHash: string; publication?: PublicationReceipt; metric?: MetricReceipt;
    modelUsage?: ModelTextUsage;
    deployment?: LocalDeploymentRequest; deploymentHealthDigest?: string }
  | { verdict: 'failed'; reason: 'artifact_missing' | 'invalid_artifact' | 'criteria_mismatch' | 'process_health_unverified';
    evidenceHash?: string; modelUsage?: ModelTextUsage };

export const systemClock: Clock = { now: Date.now };

export function timeAfter(now: number, intervalMs: number): number {
  return Math.min(now + intervalMs, Number.MAX_SAFE_INTEGER);
}

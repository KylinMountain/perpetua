import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { constants } from 'node:fs';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as yieldTurn, setTimeout as delay } from 'node:timers/promises';
import { id, planningLeaseMs, systemClock } from './domain.js';
import type { Clock, Execution, ExecutionResult, Goal, MetricReceipt, Plan, ProjectMemory, PublicationReceipt, SourceObservation,
  VerificationInput, VerificationResult } from './domain.js';
import type { Governance } from './governance.js';
import type { LocalModelPlanner } from './local-planner.js';
import { applyLocalDeployment, verifyLocalDeployment } from './local-deployments.js';
import type { LocalDeploymentProbe } from './local-deployments.js';
import { captureWorkspaceSnapshot, snapshotText, verifiedWorkspaceSnapshot } from './workspace-snapshot.js';
import type { WorkspaceSnapshotConfig } from './workspace-snapshot.js';
import { verifyCodexText } from './codex-text.js';
import type { CodexQuotaReading } from './codex-quota.js';
import type { WorkWake } from './work-wakeup.js';

type Snapshot = { goals: Goal[]; reasons: string[]; authorizedGoalIds: string[]; observations: SourceObservation[];
  memories: ProjectMemory[] };
type Planner = (snapshot: Snapshot, signal: AbortSignal) => Promise<Plan | { wait: string }>;
type SnapshotInput = { digest: string; text: string };
export type AdapterControl = { signal?: AbortSignal; snapshot?: SnapshotInput; recordSession(sessionId: string): boolean };
type Adapter = { start(execution: Execution, control: AdapterControl): Promise<ExecutionResult>;
  readSnapshot?(ref: NonNullable<Execution['modelSnapshot']>): Promise<SnapshotInput | undefined> };
type Verifier = { verify(input: VerificationInput): Promise<VerificationResult> };

const maxArtifactBytes = 65_536;
type FixtureArtifact = { value?: unknown; publication?: PublicationReceipt; metric?: MetricReceipt;
  claudeText?: unknown; dshReceipt?: { operationId: string; epoch: number; sessionId: string }; workspaceSnapshot?: unknown; codexText?: unknown };

async function readFixture(directory: string, ref: string) {
  const file = await open(join(directory, id.parse(ref)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error('Fixture artifact is not a regular file');
    const buffer = Buffer.alloc(maxArtifactBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > maxArtifactBytes) throw new Error('Fixture artifact is too large');
    const data = buffer.subarray(0, offset);
    return { data, artifact: JSON.parse(data.toString('utf8')) as FixtureArtifact | null };
  } finally {
    await file.close();
  }
}

function samePublication(actual: PublicationReceipt | undefined, expected: PublicationReceipt): boolean {
  return actual?.channelId === expected.channelId && actual.revisionDigest === expected.revisionDigest
    && actual.externalId === expected.externalId && actual.publishedAt === expected.publishedAt;
}

export async function readCodexSnapshot(directory: string, ref: NonNullable<Execution['modelSnapshot']>): Promise<SnapshotInput | undefined> {
  const { data, artifact } = await readFixture(directory, ref.artifactRef);
  const digest = createHash('sha256').update(data).digest('hex');
  if (digest === ref.evidenceDigest) return { digest, text: snapshotText(artifact?.workspaceSnapshot) };
}

export const fixturePlanner: Planner = async ({ goals, authorizedGoalIds }) => {
  const goal = goals.find(candidate => authorizedGoalIds.includes(candidate.id));
  if (!goal) return { wait: goals.length ? 'mandate_required' : 'no_actionable_goal' };
  return {
    goalId: goal.id, instruction: goal.criteria.kind === 'dshText' ? goal.criteria.prompt : goal.criteria.expected,
    justification: 'Produce a fixture whose observed value can be independently verified against the current goal.',
    units: 1,
  };
};

export class FixtureAdapter implements Adapter {
  constructor(private readonly directory: string, private readonly clock: Clock = systemClock,
    private readonly workspace?: WorkspaceSnapshotConfig) {}

  async start(execution: Execution, control?: AdapterControl): Promise<ExecutionResult> {
    if (execution.workspaceSnapshot) return captureWorkspaceSnapshot(this.directory, execution, this.workspace, control?.signal);
    if (execution.deployment) return applyLocalDeployment(this.directory, execution);
    if (execution.dshText) return { state: 'unknown', localStopped: true };
    try {
      const ref = id.parse(execution.operationId);
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const artifact = execution.publication
        ? { publication: { ...execution.publication, externalId: ref, publishedAt: this.clock.now() } }
        : execution.measurement ? await this.readMetric(execution.measurement) : { value: execution.instruction };
      await writeFile(join(this.directory, ref), JSON.stringify(artifact), { flag: 'wx', mode: 0o600 });
      return { state: 'succeeded', artifactRef: ref, used: 1 };
    } catch {
      // The in-process fixture has no descendants or work left after its file operations settle.
      return { state: 'unknown', localStopped: true };
    }
  }

  private async readMetric(request: NonNullable<Execution['measurement']>): Promise<FixtureArtifact> {
    const { artifact } = await readFixture(this.directory, request.externalId);
    if (!samePublication(artifact?.publication, request)) throw new Error('Simulated channel did not confirm the publication');
    return { metric: { ...request, value: 1, observedAt: this.clock.now() } };
  }
}

export class FixtureVerifier implements Verifier {
  constructor(private readonly directory: string, private readonly healthProbe?: LocalDeploymentProbe) {}

  async verify(input: VerificationInput): Promise<VerificationResult> {
    if (input.criteria.kind === 'localDeployment') {
      return verifyLocalDeployment(this.directory, input, this.healthProbe?.ownerId === input.ownerId ? this.healthProbe.port : undefined);
    }
    try {
      const { data, artifact } = await readFixture(this.directory, input.artifactRef);
      const evidenceHash = createHash('sha256').update(data).digest('hex');
      const mismatch = { verdict: 'failed' as const, reason: 'criteria_mismatch' as const, evidenceHash };
      if (input.criteria.kind === 'codexText' || input.criteria.kind === 'claudeText') {
        const proof = verifyCodexText(artifact?.[input.criteria.kind], input.artifactRef, input.criteria.expectedSha256);
        if (!proof) return mismatch;
        return proof.matches ? { verdict: 'accepted', evidenceHash, modelUsage: proof.usage } : { ...mismatch, modelUsage: proof.usage };
      }
      if (input.criteria.kind === 'workspaceSnapshot') return verifiedWorkspaceSnapshot(artifact?.workspaceSnapshot, input.criteria.request)
        ? { verdict: 'accepted', evidenceHash } : mismatch;
      if (input.criteria.kind === 'fixturePublication') {
        const publication = artifact?.publication;
        return publication?.channelId === input.criteria.channelId && publication.revisionDigest === input.criteria.revisionDigest
          && publication.externalId === input.artifactRef && Number.isSafeInteger(publication.publishedAt)
          ? { verdict: 'accepted', evidenceHash, publication } : mismatch;
      }
      if (input.criteria.kind === 'fixtureMeasurement') {
        const request = input.criteria.request;
        const metric = artifact?.metric;
        const source = await readFixture(this.directory, request.externalId);
        return metric && samePublication(metric, request) && samePublication(source.artifact?.publication, request)
          && metric.metricVersion === request.metricVersion && metric.windowEnd === request.windowEnd
          && metric.value === 1 && Number.isSafeInteger(metric.observedAt) && metric.observedAt >= request.windowEnd
          ? { verdict: 'accepted', evidenceHash, metric } : mismatch;
      }
      return artifact?.value === input.criteria.expected ? { verdict: 'accepted', evidenceHash } : mismatch;
    } catch (error) {
      return {
        verdict: 'failed',
        reason: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'artifact_missing' : 'invalid_artifact',
      };
    }
  }
}

// Call only at startup while holding the exclusive daemon directory lock.
export async function recoverDshCompletions(governance: Governance, ownerId: string, artifactDirectory: string): Promise<void> {
  for (const { execution, sessionId } of governance.pendingDshCompletions(ownerId)) {
    const saved = await readFixture(artifactDirectory, execution.operationId).catch(() => undefined);
    const receipt = saved?.artifact?.dshReceipt;
    if (!receipt || receipt.operationId !== execution.operationId || receipt.epoch !== execution.epoch
      || receipt.sessionId !== sessionId || typeof saved?.artifact?.value !== 'string') continue;
    governance.submitExecution(execution, { state: 'succeeded', artifactRef: execution.operationId, used: 1 });
  }
}

// Call before generic lease recovery, while holding the daemon directory lock.
export async function recoverModelTextCompletions(governance: Governance, ownerId: string, verifier: FixtureVerifier): Promise<void> {
  for (const input of governance.pendingModelTextCompletions(ownerId)) {
    governance.submitRecoveredModelTextCompletion(input, await verifier.verify(input));
  }
}

type WorkSchedule = { wake: WorkWake; fallbackMs: number | null; nextWakeAt?: () => number | undefined };
export type RuntimeObserver = { id: string; step(signal: AbortSignal): Promise<boolean>; work?: WorkSchedule };
export type RuntimeHealth = {
  state: 'starting' | 'ready' | 'degraded' | 'fatal' | 'stopping' | 'stopped';
  degraded: Array<{ worker: string; failures: number; retryAt: number; code: 'observer_failed' }>;
  fatal?: { worker: string; code: 'runtime_worker_failed' };
};

/** A domain observer may opt into the global fence for an invariant violation. */
export class RuntimeInvariantError extends Error {}

function sqlitePrimaryError(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return;
  const sqlite = error as { code?: unknown; errcode?: unknown };
  if (sqlite.code === 'ERR_SQLITE_ERROR' && typeof sqlite.errcode === 'number') return sqlite.errcode & 0xff;
}

const readyBatchSize = 32;
const maxWorkerBackoffMs = 60_000;

export class Runtime {
  private phase: Exclude<RuntimeHealth['state'], 'degraded'> = 'starting';
  private readonly degraded = new Map<string, RuntimeHealth['degraded'][number]>();
  private fatal?: RuntimeHealth['fatal'];

  health(): RuntimeHealth {
    const degraded = [...this.degraded.values()].map(worker => ({ ...worker }));
    return { state: this.phase === 'ready' && degraded.length ? 'degraded' : this.phase, degraded,
      ...(this.fatal ? { fatal: { ...this.fatal } } : {}) };
  }

  constructor(
    private readonly governance: Governance,
    private readonly planner: Planner,
    private readonly adapter: Adapter,
    private readonly verifier: Verifier,
    private readonly executionWorkers = 2,
    private readonly planningTimeoutMs = 20_000,
    private readonly localModel?: { ownerId: string; plan: LocalModelPlanner },
    private readonly readCodexQuota?: (signal?: AbortSignal) => Promise<CodexQuotaReading | undefined>,
  ) {
    if (!Number.isSafeInteger(planningTimeoutMs) || planningTimeoutMs < 1 || planningTimeoutMs >= planningLeaseMs) {
      throw new RangeError('Planning timeout must be positive and shorter than the planning lease');
    }
  }

  async tick(): Promise<boolean> {
    return await this.verify() || await this.reconcilePublication() || await this.reconcileDeployment() || await this.execute() || await this.plan()
      || this.governance.produceDueBrief() || this.governance.produceDueAttention() || this.governance.produceDueSecretary();
  }

  private async verify(): Promise<boolean> {
    const verification = this.governance.nextVerification();
    if (!verification) return false;
    const result = await this.verifier.verify(verification);
    this.governance.submitVerification(verification, result);
    return true;
  }

  private async reconcilePublication(): Promise<boolean> {
    const check = this.governance.nextPublicationReconciliation();
    if (!check) return false;
    this.governance.submitPublicationReconciliation(check, await this.verifier.verify(check));
    return true;
  }

  private async reconcileDeployment(): Promise<boolean> {
    const check = this.governance.nextLocalDeploymentCheck();
    if (!check) return false;
    this.governance.submitLocalDeploymentCheck(check, await this.verifier.verify(check));
    return true;
  }

  private async execute(signal?: AbortSignal): Promise<boolean> {
    const execution = this.governance.claimExecution();
    if (!execution) return false;
    const snapshot = execution.modelSnapshot ? await this.adapter.readSnapshot?.(execution.modelSnapshot).catch(() => undefined) : undefined;
    const inputReady = !execution.modelSnapshot || snapshot !== undefined;
    const quota = execution.codexText && inputReady && this.readCodexQuota ? await this.readCodexQuota(signal).catch(() => undefined) : undefined;
    const modelTurn = execution.codexText || execution.claudeText;
    if (signal?.aborted && modelTurn) return false;
    if (!this.governance.authorizeExecution(execution, quota, snapshot?.digest)) return true;
    const stop = execution.dshText || modelTurn ? new AbortController() : undefined;
    const watcher = stop && setInterval(() => {
      try {
        const permitted = modelTurn ? this.governance.modelTextExecutionMayContinue(execution)
          : this.governance.dshExecutionMayContinue(execution);
        if (!permitted) stop.abort();
      } catch {
        stop.abort();
      }
    }, 100);
    const executionSignal = stop ? (signal ? AbortSignal.any([signal, stop.signal]) : stop.signal) : signal;
    let result: ExecutionResult;
    try {
      result = await this.adapter.start(execution, {
        signal: executionSignal, snapshot, recordSession: sessionId => this.governance.recordDshSession(execution, sessionId),
      });
    } catch {
      result = { state: 'unknown' };
    } finally {
      if (watcher) clearInterval(watcher);
    }
    this.governance.submitExecution(execution, result);
    return true;
  }

  private async plan(stopping?: AbortSignal): Promise<boolean> {
    if (stopping?.aborted) return false;
    const input = this.governance.claimPlanning();
    if (!input) return false;
    if (input.planningDeferred) {
      this.governance.submitPlanning(input, undefined);
      return true;
    }
    const local = this.localModel?.ownerId === input.ownerId ? this.localModel : undefined;
    const admission = this.governance.admitLocalPlanning(input, local !== undefined);
    if (admission.mode === 'hold') {
      this.governance.holdPlanning(input, admission.hold);
      return true;
    }
    const revoked = new AbortController();
    const allowed = () => admission.mode !== 'model' || this.governance.localPlanningMayContinue(input, admission.version);
    const check = () => {
      try { if (!allowed()) revoked.abort(); }
      catch { revoked.abort(); }
    };
    const watcher = admission.mode === 'model' ? setInterval(check, 100) : undefined;
    const deadline = new AbortController();
    const expire = () => deadline.abort(new DOMException('Planning deadline exceeded', 'TimeoutError'));
    const deadlineAt = performance.now() + this.planningTimeoutMs;
    const timer = setTimeout(expire, this.planningTimeoutMs);
    const signal = AbortSignal.any([deadline.signal, revoked.signal, ...(stopping ? [stopping] : [])]);
    let listener: Disposable | undefined;
    let plan: Plan | { wait: string } | undefined;
    try {
      const snapshot = structuredClone({
        goals: input.goals, reasons: input.reasons, authorizedGoalIds: input.authorizedGoalIds, observations: input.observations,
        memories: input.memories,
      });
      signal.throwIfAborted();
      const aborted = new Promise<never>((_, reject) => {
        listener = addAbortListener(signal, () => reject(signal.reason));
      });
      const request = Promise.resolve().then(() => {
        if (admission.mode === 'model') check();
        signal.throwIfAborted();
        return admission.mode === 'model' ? local!.plan(admission.model, snapshot, signal) : this.planner(snapshot, signal);
      });
      plan = await Promise.race([request, aborted]);
    } catch {
      plan = undefined;
    } finally {
      clearTimeout(timer);
      if (watcher) clearInterval(watcher);
      listener?.[Symbol.dispose]();
    }
    if (stopping?.aborted) return true;
    if (performance.now() >= deadlineAt) expire();
    if (revoked.signal.aborted || (!deadline.signal.aborted && !allowed())) {
      this.governance.holdPlanning(input, { reason: 'local_planner_context_changed' });
    } else if (deadline.signal.aborted) this.governance.timeoutPlanning(input);
    else this.governance.submitPlanning(input, plan);
    return true;
  }

  async run(signal: AbortSignal, observeSources: RuntimeObserver[] = [], onFatal?: () => void, work?: WorkSchedule): Promise<void> {
    if (this.phase !== 'starting') throw new RuntimeInvariantError('runtime_already_started');
    const failure = new AbortController();
    const stopping = AbortSignal.any([signal, failure.signal]);
    this.phase = stopping.aborted ? 'stopping' : 'ready';
    const listener = addAbortListener(stopping, () => { if (!this.fatal) this.phase = 'stopping'; });
    const worker = async (id: string, step: () => Promise<boolean>, isolate = false, schedule?: WorkSchedule) => {
      let readyBatch = 0, failures = 0;
      try {
        while (!stopping.aborted) {
          const scannedAt = schedule?.wake.snapshot();
          let ready: boolean, scheduledAt: number | undefined;
          try {
            ready = await step();
            if (!ready && !stopping.aborted) scheduledAt=schedule?.nextWakeAt?.();
          } catch (error) {
            if (stopping.aborted) return; // Shutdown is not another observer error.
            const sqlite = sqlitePrimaryError(error);
            const transientStoreContention = sqlite === 5 || sqlite === 6; // SQLITE_BUSY / SQLITE_LOCKED
            const corruptStore = sqlite === 11 || sqlite === 26; // SQLITE_CORRUPT / SQLITE_NOTADB
            if (error instanceof RuntimeInvariantError || corruptStore || (!isolate && !transientStoreContention)) {
              this.fatal = { worker: id, code: 'runtime_worker_failed' };
              this.phase = 'fatal'; // Fence before notifying or waiting for any other worker.
              failure.abort();
              onFatal?.();
              return;
            }
            failures++;
            readyBatch = 0;
            const retryMs = Math.min(maxWorkerBackoffMs, 1_000 * 2 ** Math.min(6, failures - 1));
            this.degraded.set(id, { worker: id, failures, retryAt: Date.now() + retryMs, code: 'observer_failed' });
            await delay(retryMs, undefined, { signal: stopping });
            continue;
          }
          if (failures > 0) { failures = 0; this.degraded.delete(id); }
          if (!ready) {
            readyBatch = 0;
            if (schedule && scannedAt !== undefined) {
              // A committed future row needs its own wake even with the generic
              // rescan disabled. A deadline that became due during the scan is
              // retried promptly, not with a zero-delay hot loop.
              const dueDelay = scheduledAt===undefined || !Number.isSafeInteger(scheduledAt) ? null
                : Math.max(25,Math.min(2_147_483_647,scheduledAt-Date.now()));
              const fallback=schedule.fallbackMs;
              const timed=dueDelay!==null && (fallback===null || dueDelay<fallback);
              await schedule.wake.wait(scannedAt,stopping,timed ? dueDelay : fallback,timed);
            } else await delay(250, undefined, { signal: stopping });
          } else if (++readyBatch >= readyBatchSize) {
            readyBatch = 0;
            await yieldTurn(undefined, { signal: stopping });
          }
        }
      } catch (error) {
        if (!stopping.aborted) {
          this.fatal = { worker: id, code: 'runtime_worker_failed' };
          this.phase = 'fatal';
          failure.abort();
          onFatal?.();
        } else if ((error as Error).name !== 'AbortError') {
          throw new RuntimeInvariantError('runtime_worker_failed');
        }
      }
    };
    try {
      await Promise.allSettled([
        worker('owner-briefing', async () => {
          const brief = this.governance.produceDueBrief();
          const attention = this.governance.produceDueAttention();
          const secretary = this.governance.produceDueSecretary();
          return brief || attention || secretary || await this.plan(stopping);
        }),
        worker('planning', () => this.plan(stopping), false, work),
        ...Array.from({ length: this.executionWorkers }, (_, slot) => worker('execution-' + (slot + 1), () => this.execute(stopping), false, work)),
        worker('verification', () => this.verify(), false, work),
        worker('publication-reconciliation', () => this.reconcilePublication()),
        worker('deployment-reconciliation', () => this.reconcileDeployment()),
        ...observeSources.map(source => worker(source.id, () => source.step(stopping), true, source.work)),
      ]);
      if (this.fatal) throw new RuntimeInvariantError(this.fatal.code);
    } finally {
      listener[Symbol.dispose]();
      if (!this.fatal) this.phase = 'stopped';
    }
  }
}

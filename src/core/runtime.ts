import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { id } from './domain.js';
import type { Execution, ExecutionResult, Goal, Plan, VerificationInput, VerificationResult } from './domain.js';
import type { Governance } from './governance.js';

type Snapshot = { goals: Goal[]; reasons: string[]; authorizedGoalIds: string[] };
type Planner = (snapshot: Snapshot) => Promise<Plan | { wait: string }>;
type Adapter = { start(execution: Execution): Promise<ExecutionResult> };
type Verifier = { verify(input: VerificationInput): Promise<VerificationResult> };

const maxArtifactBytes = 65_536;

export const fixturePlanner: Planner = async ({ goals, authorizedGoalIds }) => {
  const goal = goals.find(candidate => authorizedGoalIds.includes(candidate.id));
  if (!goal) return { wait: goals.length ? 'mandate_required' : 'no_actionable_goal' };
  return {
    goalId: goal.id, instruction: goal.criteria.expected,
    justification: 'Produce a fixture whose observed value can be independently verified against the current goal.',
    units: 1,
  };
};

export class FixtureAdapter implements Adapter {
  constructor(private readonly directory: string) {}

  async start(execution: Execution): Promise<ExecutionResult> {
    const ref = id.parse(execution.operationId);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await writeFile(join(this.directory, ref), JSON.stringify({ value: execution.instruction }), { flag: 'wx', mode: 0o600 });
    return { state: 'succeeded', artifactRef: ref, used: 1 };
  }
}

export class FixtureVerifier implements Verifier {
  constructor(private readonly directory: string) {}

  async verify(input: VerificationInput): Promise<VerificationResult> {
    try {
      const file = await open(join(this.directory, id.parse(input.artifactRef)),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!(await file.stat()).isFile()) return { verdict: 'failed', reason: 'invalid_artifact' };
        const buffer = Buffer.alloc(maxArtifactBytes + 1);
        let offset = 0;
        while (offset < buffer.length) {
          const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        if (offset > maxArtifactBytes) return { verdict: 'failed', reason: 'invalid_artifact' };
        const data = buffer.subarray(0, offset);
        const evidenceHash = createHash('sha256').update(data).digest('hex');
        const value = JSON.parse(data.toString('utf8'))?.value as unknown;
        return value === input.criteria.expected
          ? { verdict: 'accepted', evidenceHash }
          : { verdict: 'failed', reason: 'criteria_mismatch', evidenceHash };
      } finally {
        await file.close();
      }
    } catch (error) {
      return {
        verdict: 'failed',
        reason: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'artifact_missing' : 'invalid_artifact',
      };
    }
  }
}

export class Runtime {
  constructor(
    private readonly governance: Governance,
    private readonly planner: Planner,
    private readonly adapter: Adapter,
    private readonly verifier: Verifier,
  ) {}

  async tick(): Promise<boolean> {
    return await this.verify() || await this.execute() || await this.plan();
  }

  private async verify(): Promise<boolean> {
    const verification = this.governance.nextVerification();
    if (!verification) return false;
    const result = await this.verifier.verify(verification);
    this.governance.submitVerification(verification, result);
    return true;
  }

  private async execute(): Promise<boolean> {
    const execution = this.governance.claimExecution();
    if (!execution) return false;
    if (!this.governance.authorizeExecution(execution)) return true;
    let result: ExecutionResult;
    try {
      result = await this.adapter.start(execution);
    } catch {
      result = { state: 'unknown' };
    }
    this.governance.submitExecution(execution, result);
    return true;
  }

  private async plan(): Promise<boolean> {
    const input = this.governance.claimPlanning();
    if (!input) return false;
    let plan: Plan | { wait: string };
    try {
      plan = await this.planner({ goals: input.goals, reasons: input.reasons, authorizedGoalIds: input.authorizedGoalIds });
    } catch {
      plan = { wait: 'planning_error' };
    }
    this.governance.submitPlanning(input, plan);
    return true;
  }

  async run(signal: AbortSignal): Promise<void> {
    const failure = new AbortController();
    const stopping = AbortSignal.any([signal, failure.signal]);
    const worker = async (step: () => Promise<boolean>) => {
      try {
        while (!stopping.aborted) {
          if (!await step()) await delay(250, undefined, { signal: stopping });
        }
      } catch (error) {
        if (stopping.aborted && (error as Error).name === 'AbortError') return;
        failure.abort();
        throw error;
      }
    };
    const results = await Promise.allSettled([
      worker(() => this.plan()), worker(() => this.plan()),
      worker(() => this.execute()), worker(() => this.execute()),
      worker(() => this.verify()),
    ]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
}

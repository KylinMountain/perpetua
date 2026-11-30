import { z } from 'zod';

export const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
const title = z.string().trim().min(1).max(160);
const description = z.string().trim().min(1).max(8_000);
const nat = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positive = nat.min(1);
export const fixtureAction = 'fixture.write';

export const criterionSchema = z.strictObject({
  kind: z.literal('fixtureValue'),
  expected: z.string().min(1).max(8_000),
});

const request = z.strictObject({ commandId: id, projectId: id, version: z.literal(1) });
const existing = request.extend({ expectedVersion: positive });
export const ownerCommandSchema = z.discriminatedUnion('type', [
  request.extend({ type: z.literal('CreateProject'), payload: z.strictObject({ title, workspace: description }) }),
  existing.extend({ type: z.literal('ActivateCharter'), payload: z.strictObject({ purpose: description, reportIntervalMs: positive }) }),
  existing.extend({ type: z.literal('SetGoal'), payload: z.strictObject({
    goalId: id, title, baseline: description, target: description, criteria: criterionSchema, reviewIntervalMs: positive,
  }) }),
  existing.extend({ type: z.literal('SetBudget'), payload: z.strictObject({ units: nat }) }),
  existing.extend({ type: z.literal('UpdatePriority'), payload: z.strictObject({ priority: nat.max(3) }) }),
  existing.extend({ type: z.literal('GrantMandate'), payload: z.strictObject({
    goalId: id, action: z.literal(fixtureAction), maxUnits: positive, expiresAt: positive,
  }) }),
  existing.extend({ type: z.literal('RevokeMandate'), payload: z.strictObject({ goalId: id }) }),
  existing.extend({ type: z.literal('PauseProject'), payload: z.strictObject({}) }),
  existing.extend({ type: z.literal('ResumeProject'), payload: z.strictObject({}) }),
]);

export type OwnerCommand = z.infer<typeof ownerCommandSchema>;
export type Criterion = z.infer<typeof criterionSchema>;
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
};

export type ProjectScope = { ownerId: string; projectId: string };

export type PlanningInput = ProjectScope & {
  token: string;
  generation: number;
  project: Project;
  goals: Goal[];
  reasons: string[];
  authorizedGoalIds: string[];
};

export type Plan = {
  goalId: string;
  instruction: string;
  justification: string;
  units: number;
};

export type Execution = ProjectScope & {
  dispatchId: string;
  operationId: string;
  epoch: number;
  instruction: string;
};

export type ExecutionResult =
  | { state: 'succeeded'; used: number; artifactRef: string }
  | { state: 'unknown' };

export type VerificationInput = ProjectScope & {
  taskId: string;
  dispatchId: string;
  artifactRef: string;
  criteria: Criterion;
};

export type VerificationResult =
  | { verdict: 'accepted'; evidenceHash: string }
  | { verdict: 'failed'; reason: 'artifact_missing' | 'invalid_artifact' | 'criteria_mismatch'; evidenceHash?: string };

export const systemClock: Clock = { now: Date.now };

export function timeAfter(now: number, intervalMs: number): number {
  return Math.min(now + intervalMs, Number.MAX_SAFE_INTEGER);
}

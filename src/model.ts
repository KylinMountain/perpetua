import { parseTaskInput } from './validation.js';
import type { EngineeringCheck } from './engineering-check.js';

const adapterNames = ['fake', 'dsh', 'codex', 'claude', 'acp', 'codex-acp', 'claude-acp'] as const;
export type AdapterName = (typeof adapterNames)[number];

export interface Project {
  id: string;
  workspace: string;
  limitUnits: number;
  policyVersion: number;
  paused: number;
}

export interface TaskSpec {
  id: string;
  projectId: string;
  goal: string;
  prompt: string;
  evidencePath: string;
  expectedSha256: string;
  adapter: AdapterName;
  reserveUnits: number;
  timeoutMs: number;
  dueAt: number;
}

export interface Task extends TaskSpec {
  status: string;
  policyVersion: number | null;
  approvedUntil: number | null;
}

export interface Dispatch {
  id: string;
  taskId: string;
  projectId: string;
  adapter: AdapterName;
  owner: string;
  workspace: string;
  reserveUnits: number;
  timeoutMs: number;
  leaseUntil: number;
}

export type Result = ({ status: 'succeeded' | 'failed' | 'cancelled'; usedUnits: number | null; detail: string }
  | { status: 'unknown'; detail: string }) & { sessionRef?: string; engineeringCheck?: EngineeringCheck };

export interface Adapter {
  execute(task: Task, dispatch: Dispatch, signal: AbortSignal, recordSession: (id: string) => void): Promise<Result>;
}

export function integer(value: unknown, field: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function required(value: unknown, field: string, max = 4096): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw new Error(`Invalid ${field}`);
  }
  return value;
}

export function taskSpec(input: unknown): TaskSpec {
  const spec = parseTaskInput(input);
  return { ...spec, adapter: adapterName(spec.adapter) };
}

export function adapterName(value: unknown): AdapterName {
  const adapter = adapterNames.find(name => name === value);
  if (!adapter) throw new Error('Unsupported adapter');
  return adapter;
}

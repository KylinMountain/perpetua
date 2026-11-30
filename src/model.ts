export type AdapterName = 'fake' | 'dsh' | 'codex' | 'claude' | 'acp';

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
  | { status: 'unknown'; detail: string }) & { sessionRef?: string };

export interface Adapter {
  execute(task: Task, dispatch: Dispatch, signal: AbortSignal, recordSession: (id: string) => void): Promise<Result>;
}

const adapters = new Set<string>(['fake', 'dsh', 'codex', 'claude', 'acp']);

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
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected a task object');
  const row = input as Record<string, unknown>;
  const adapter = required(row.adapter, 'adapter', 16);
  const expectedSha256 = required(row.expectedSha256, 'expectedSha256', 64);
  const evidencePath = required(row.evidencePath, 'evidencePath');
  if (!adapters.has(adapter)) throw new Error('Unsupported adapter');
  if (!/^[a-f0-9]{64}$/.test(expectedSha256)) throw new Error('Expected a lowercase SHA-256 digest');
  if (evidencePath.split(/[\\/]/).some(part => !part || part === '..' || part === '.') ||
      evidencePath.includes(':') || evidencePath.includes('\\')) {
    throw new Error('Expected a workspace-relative evidence path');
  }
  return {
    id: required(row.id, 'task ID', 128),
    projectId: required(row.projectId, 'project ID', 128),
    goal: required(row.goal, 'goal', 1024),
    prompt: required(row.prompt, 'prompt', 16000),
    evidencePath,
    expectedSha256,
    adapter: adapter as AdapterName,
    reserveUnits: integer(row.reserveUnits, 'reserveUnits', adapter === 'fake' ? 0 : 1, 1_000_000_000),
    timeoutMs: integer(row.timeoutMs ?? 60_000, 'timeoutMs', 10, 3_600_000),
    dueAt: integer(row.dueAt ?? 0, 'dueAt'),
  };
}

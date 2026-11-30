import { z } from 'zod';

const text = (max: number) => z.string().max(max).refine(
  value => value.trim().length > 0 && !value.includes('\0'), 'Expected non-blank text without NUL characters',
);
const integer = (min: number, max: number) => z.number().int().min(min).max(max);

const taskInput = z.object({
  id: text(128),
  projectId: text(128),
  goal: text(1024),
  prompt: text(16000),
  evidencePath: text(4096).refine(
    value => !value.includes(':') && !value.includes('\\') &&
      value.split('/').every(part => part && part !== '.' && part !== '..'),
    'Expected a workspace-relative evidence path',
  ),
  expectedSha256: z.string().regex(/^[a-f0-9]{64}$/, 'Expected a lowercase SHA-256 digest'),
  adapter: text(16),
  reserveUnits: integer(0, 1_000_000_000),
  timeoutMs: integer(10, 3_600_000).nullish().transform(value => value ?? 60_000),
  dueAt: integer(0, Number.MAX_SAFE_INTEGER).nullish().transform(value => value ?? 0),
}).refine(value => value.adapter === 'fake' || value.reserveUnits > 0, {
  path: ['reserveUnits'], message: 'Real adapters require a positive reservation',
});

export function parseTaskInput(input: unknown) {
  const parsed = taskInput.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue.path.join('.') || 'task';
    throw new Error(`Invalid ${field}: ${issue.message}`);
  }
  return parsed.data;
}

import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { z } from 'zod';

const run = promisify(execFile);
const window = z.object({ usedPercent: z.number().min(0).max(100), resetsAt: z.number().int().positive().max(100_000_000_000) });
const limits = z.object({ primary: window.nullish(), secondary: window.nullish() });
const readingSchema = z.strictObject({ observedAt: z.number().int().nonnegative(), windows: z.array(window).min(1).max(2) });
export const codexQuotaCeiling = 95;
export type CodexQuotaReading = z.infer<typeof readingSchema>;

export function codexEnvironment() {
  return Object.fromEntries(['HOME', 'PATH', 'TMPDIR'].flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
}

export function parseCodexQuota(raw: unknown, observedAt: number): CodexQuotaReading | undefined {
  const parsed = limits.safeParse(raw);
  if (!parsed.success) return;
  const windows = [parsed.data.primary, parsed.data.secondary].flatMap(item => item ? [item] : []);
  if (windows.length) return { observedAt, windows };
}

export function assessCodexQuota(reading: CodexQuotaReading | undefined, now: number) {
  const parsed = readingSchema.safeParse(reading);
  if (!parsed.success) return { status: 'unavailable' } as const;
  const { observedAt, windows } = parsed.data;
  if (observedAt > now || now - observedAt > 10_000 || windows.some(window => window.resetsAt * 1_000 <= now)) {
    return { status: 'unavailable' } as const;
  }
  const usedPercent = Math.max(...windows.map(window => window.usedPercent));
  const nextResetAt = Math.min(...windows.map(window => window.resetsAt)) * 1_000;
  return { status: usedPercent >= codexQuotaCeiling ? 'ceiling_reached' : 'available',
    observedAt, windowCount: windows.length, usedPercent, nextResetAt } as const;
}

export async function readCodexQuota(bin: string, stopping?: AbortSignal): Promise<CodexQuotaReading | undefined> {
  const cwd = await mkdtemp(join(tmpdir(), 'perpetua-codex-quota-'));
  const timeout = AbortSignal.timeout(5_000);
  const signal = stopping ? AbortSignal.any([stopping, timeout]) : timeout;
  try {
    const query = run(bin, ['app-server', '--listen', 'stdio://', '--disable', 'plugins', '--disable', 'remote_plugin',
      '--disable', 'hooks', '-c', 'mcp_servers={}'], { cwd, env: codexEnvironment(), signal, maxBuffer: 65_536 });
    const child = query.child;
    const send = (method: string, params?: unknown, id?: number) => child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n');
    child.stdin?.on('error', () => {});
    let reading: CodexQuotaReading | undefined;
    let initialized = false;
    if (child.stdout) createInterface({ input: child.stdout }).on('line', line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event?.id === 1 && event.result && !initialized) {
        initialized = true;
        send('initialized');
        send('account/rateLimits/read', undefined, 2);
      } else if (event?.id === 1 || event?.id === 2) {
        if (event.id === 2 && initialized && !event.error) reading = parseCodexQuota(event.result?.rateLimits, Date.now());
        child.stdin?.end();
      }
    });
    send('initialize', { clientInfo: { name: 'perpetua', version: '0.1.0' } }, 1);
    await query;
    return reading;
  } catch { return; } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

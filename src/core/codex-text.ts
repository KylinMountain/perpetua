import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import { id } from './domain.js';
import type { Execution, ExecutionResult, ModelTextKind } from './domain.js';
import type { LocalNode } from './local-placement.js';
import { codexEnvironment } from './codex-quota.js';

const run = promisify(execFile);
export const tokens = z.number().int().nonnegative();
const usageSchema = z.object({ input_tokens: tokens, cached_input_tokens: tokens, output_tokens: tokens })
  .refine(usage => usage.cached_input_tokens <= usage.input_tokens && usage.input_tokens > 0 && usage.output_tokens > 0);
export const receiptSchema = z.strictObject({ operationId: id, sessionId: z.uuid(), value: z.string().min(1).max(8_000), usage: usageSchema });
const disabled = ['shell_tool', 'unified_exec', 'plugins', 'hooks', 'remote_plugin', 'tool_suggest', 'skill_search',
  'enable_mcp_apps', 'standalone_web_search', 'request_permissions_tool'];
export const codexTextArgs = ['--ask-for-approval', 'never', 'exec', '--json', '--ephemeral', '--skip-git-repo-check',
  '--ignore-user-config', '--ignore-rules', '--sandbox', 'read-only', ...disabled.flatMap(name => ['--disable', name]),
  '-c', 'web_search="disabled"', '-c', 'mcp_servers={}', '-'];

export function configuredTextExecutable(bin: string | undefined, label: string): string | undefined {
  if (bin === undefined) return;
  if (process.platform !== 'darwin' || !isAbsolute(bin)) throw new Error(label + ' text requires an absolute macOS CLI path');
  const actual = realpathSync(bin);
  if (!statSync(actual).isFile()) throw new Error(label + ' CLI path is not a file');
  accessSync(actual, constants.X_OK);
  return actual;
}

export function codexTextNode(node: LocalNode, bin?: string): LocalNode {
  return modelTextNode(node, 'codexText', codexTextArgs, bin);
}

export function configuredCodexText(bin: string | undefined) {
  return configuredTextExecutable(bin, 'Codex');
}

export function modelTextNode(node: LocalNode, kind: ModelTextKind, args: string[], bin?: string): LocalNode {
  if (!bin) return node;
  return now => {
    const offer = node(now);
    const version = createHash('sha256').update(JSON.stringify([offer.capabilityVersion, bin, args])).digest('hex');
    return { ...offer, capabilityVersion: version, taskKinds: [...offer.taskKinds, kind] };
  };
}

export function codexTextReceipt(stdout: string, operationId: string) {
  const events = stdout.trim().split('\n').map(line => JSON.parse(line));
  const lifecycle = events.filter(event => !event?.type?.startsWith('item.'));
  if (lifecycle.map(event => event?.type).join(',') !== 'thread.started,turn.started,turn.completed'
    || events[0] !== lifecycle[0] || events[1] !== lifecycle[1] || events.at(-1) !== lifecycle[2]) return;
  const items = events.slice(2, -1);
  if (items.some(event => !['item.started', 'item.updated', 'item.completed'].includes(event.type)
    || !['reasoning', 'agent_message'].includes(event.item?.type))) return;
  const message = items.findLast(event => event.type === 'item.completed' && event.item.type === 'agent_message');
  const parsed = receiptSchema.safeParse({ operationId, sessionId: lifecycle[0].thread_id,
    value: typeof message?.item.text === 'string' ? message.item.text.trim() : undefined, usage: lifecycle[2].usage });
  if (parsed.success) return parsed.data;
}

export function verifyCodexText(artifact: unknown, operationId: string, expectedSha256: string) {
  const parsed = receiptSchema.safeParse(artifact);
  if (!parsed.success || parsed.data.operationId !== operationId) return;
  return { matches: createHash('sha256').update(parsed.data.value).digest('hex') === expectedSha256, usage: parsed.data.usage };
}

export async function runCodexText(directory: string, bin: string, execution: Execution, stopping?: AbortSignal, snapshotText?: string): Promise<ExecutionResult> {
  return runModelText(directory, bin, execution, {
    kind: 'codexText', args: codexTextArgs, env: codexEnvironment, parse: codexTextReceipt,
  }, stopping, snapshotText);
}

export async function runModelText(directory: string, bin: string, execution: Execution, adapter: {
  kind: ModelTextKind; args: string[]; env: (cwd: string) => NodeJS.ProcessEnv;
  parse: (stdout: string, operationId: string) => z.infer<typeof receiptSchema> | undefined;
}, stopping?: AbortSignal, snapshotText?: string, timeoutMs = 24_000): Promise<ExecutionResult> {
  const cwd = await mkdtemp(join(tmpdir(), 'perpetua-model-text-'));
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = stopping ? AbortSignal.any([stopping, timeout]) : timeout;
  let localStopped = true;
  let closed: Promise<void> | undefined;
  try {
    signal.throwIfAborted();
    const turn = run(bin, adapter.args, { cwd, env: adapter.env(cwd), encoding: 'utf8', signal, maxBuffer: 262_144 });
    localStopped = turn.child.pid === undefined;
    closed = new Promise(resolve => turn.child.once('close', () => { localStopped = true; resolve(); }));
    turn.child.stdin?.on('error', () => {});
    turn.child.stdin?.end(snapshotText === undefined ? execution.instruction :
      execution.instruction + '\n\nAttached Git snapshot (JSON)\n' + snapshotText);
    const { stdout } = await turn;
    const artifactRef = id.parse(execution.operationId);
    const receipt = adapter.parse(stdout, artifactRef);
    if (!receipt) return { state: 'unknown', localStopped: true };
    signal.throwIfAborted();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(join(directory, artifactRef), JSON.stringify({ [adapter.kind]: receipt }), { flag: 'wx', mode: 0o600, flush: true });
    return { state: 'succeeded', used: 1, artifactRef };
  } catch {
    if (!localStopped && closed) await Promise.race([closed, delay(350)]);
    return localStopped ? { state: 'unknown', localStopped: true } : { state: 'unknown' };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

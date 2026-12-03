// Talk to a running DSH desktop app over its own loopback `/api` so the secretary's turn reaches the
// session even while the app holds its write lock. Headless `dsh --session-id` resume fails with
// "already owned by an active write handle" whenever the Owner has that session open; the desktop's
// own session-controller queues the prompt internally and never contends for that lock.
//
// Auth: the app signs browser cookies with an HMAC secret stored under `client-connection/browser-session`
// in ~/.dsh/.credentials.yaml. We read that secret, forge the same v1 cookie the app would mint for a
// loopback authority, and call the unary RPC. The secret stays in memory and is never logged or returned.

import { execFile } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const dshHome = () => process.env.DSH_HOME || join(homedir(), '.dsh');
const base64url = (data: Buffer | string) => Buffer.from(data).toString('base64url');

// One pending RPC must not outlive the whole turn; `wait` is polled with a shorter server-side timeout.
const waitPollMs = 25_000;

type PromptText = { readonly text: string; readonly sessionId: string };

// A DSH session event frame as session/wait returns it (newest first); only assistant text is read.
type WaitValue = {
  readonly reason: 'idle' | 'input-required' | 'timeout';
  readonly output: { readonly records: readonly { readonly event?: { readonly data?: { readonly message?: {
    readonly role?: string; readonly content?: readonly { readonly type?: string; readonly text?: unknown }[] } } } }[] };
};

export type DshDesktop = {
  // Resolve (idempotently create) the workspace registered over a directory, returning its id.
  workspaceFor(path: string): Promise<string>;
  // Create a session owned by a DSH workspace (so it shows under that group) or a plain directory.
  create(target: { workspaceId?: string; cwd?: string }): Promise<string>;
  // Queue one prompt on an existing session and return the assistant's final text, as the CLI's `final.text`.
  prompt(sessionId: string, text: string, signal?: AbortSignal): Promise<PromptText | undefined>;
};

// Every LISTEN socket whose owning process command mentions DeepSeek; the desktop app's API port is among them.
async function listenPorts(): Promise<number[]> {
  const stdout = await new Promise<string>((resolve) => {
    execFile('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fcn'], { maxBuffer: 4 * 1024 * 1024 },
      (error, out) => resolve(error ? '' : out));
  });
  let command = '';
  const ports = new Set<number>();
  for (const line of stdout.split('\n')) {
    if (line[0] === 'c') command = line.slice(1);
    else if (line[0] === 'n' && /DeepSeek/i.test(command)) {
      const match = /127\.0\.0\.1:(\d+)$/.exec(line);
      if (match) ports.add(Number(match[1]));
    }
  }
  return [...ports];
}

// Read the browser-session HMAC secret. Returns the raw key bytes, kept only in memory.
async function readSecret(home: string): Promise<Buffer | undefined> {
  let text: string;
  try { text = await readFile(join(home, '.credentials.yaml'), 'utf8'); } catch { return undefined; }
  const block = text.split('client-connection/browser-session:')[1];
  const encoded = block && /secret:\s*(\S+)/.exec(block)?.[1];
  return encoded ? Buffer.from(encoded, 'base64url') : undefined;
}

// The v1 cookie the app accepts for a loopback authority: name is sha256(authority), value is signed JSON.
function cookie(authority: string, secret: Buffer): string {
  const now = Date.now();
  const body = base64url(JSON.stringify({ version: 1, authority, issuedAt: now - 1000, expiresAt: now + 3_600_000 }));
  const signature = base64url(createHmac('sha256', secret).update(body).digest());
  return `dsh-auth-${base64url(createHash('sha256').update(authority).digest())}=v1.${body}.${signature}`;
}

// One unary `/api/<endpoint>` call. Methods with a single `request` argument pass it; no-arg methods pass `{}`.
async function unary(port: number, secret: Buffer, endpoint: string, request?: unknown, signal?: AbortSignal): Promise<unknown> {
  const authority = `127.0.0.1:${port}`;
  const response = await fetch(`http://${authority}/api/${endpoint}`, {
    method: 'POST', signal,
    headers: { cookie: cookie(authority, secret), 'content-type': 'application/json', host: authority },
    body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: endpoint,
      payload: { args: request === undefined ? {} : { request } } }),
  });
  const envelope = await response.json() as { result?: { ok?: boolean; value?: unknown; error?: { message?: string } } };
  if (envelope.result?.ok !== true) throw new Error(`dsh ${endpoint}: ${envelope.result?.error?.message ?? response.status}`);
  return envelope.result.value;
}

function finalText(records: WaitValue['output']['records']): string | undefined {
  // Records arrive newest first; the last assistant message of the turn is the first assistant record here.
  const message = records.find(record => record.event?.data?.message?.role === 'assistant')?.event?.data?.message;
  const text = (message?.content ?? []).filter(part => part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text as string).join('');
  return text.length > 0 ? text : undefined;
}

// Connect to a running DSH desktop app, or return null when none is reachable (no app, no secret, no auth).
// `totalMs` bounds the whole prompt-and-wait round trip.
export async function connectDshDesktop(
  options: { home?: string; totalMs?: number; discover?: () => Promise<number[]> } = {},
): Promise<DshDesktop | undefined> {
  const home = options.home ?? dshHome();
  const totalMs = options.totalMs ?? 8 * 60_000;
  const secret = await readSecret(home);
  if (!secret) return undefined;
  let port: number | undefined;
  for (const candidate of await (options.discover ?? listenPorts)()) {
    // modelCatalog is a cheap no-arg read that also proves the forged cookie authenticates on this port.
    try { await unary(candidate, secret, 'session/modelCatalog'); port = candidate; break; } catch { /* not the app */ }
  }
  if (port === undefined) return undefined;

  const call = (endpoint: string, request?: unknown, signal?: AbortSignal) => unary(port, secret, endpoint, request, signal);
  return {
    async workspaceFor(path) {
      const value = await call('workspace/create', { path }) as { workspace: { workspaceId: string } };
      return value.workspace.workspaceId;
    },
    async create(target) {
      const value = await call('session/create', target) as { sessionId: string };
      return value.sessionId;
    },
    async prompt(sessionId, text, signal) {
      const before = await call('session/state', { sessionId }, signal) as { cursor: number };
      await call('session/prompt', { requestId: randomUUID(), sessionId, mode: 'queue',
        content: [{ type: 'text', text }] }, signal);
      const deadline = Date.now() + totalMs;
      while (Date.now() < deadline) {
        const wait = await call('session/wait',
          { sessionId, timeoutMs: Math.min(waitPollMs, Math.max(1000, deadline - Date.now())), afterSeq: before.cursor },
          signal) as WaitValue;
        if (wait.reason !== 'timeout' && wait.output.records.length > 0) {
          const text2 = finalText(wait.output.records);
          return text2 === undefined ? undefined : { text: text2, sessionId };
        }
        if (wait.reason === 'input-required') return undefined;
      }
      return undefined;
    },
  };
}

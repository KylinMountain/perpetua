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

export type DshWorktree = { path: string; branch: string; baseCommit: string; repositoryRoot: string };
export type PromptImage = { readonly mime: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; readonly data: Uint8Array };
type PromptText = { readonly text: string; readonly sessionId: string };
// The submitted turn has its own end frame but no reply that can be shown.
type PromptNoReply = { readonly noReply: true; readonly sessionId: string };
export type DshTurnCheckpoint = { afterSeq: number; promptDigest: string };
export type DshTerminalFailure = 'image_unscreenable' | 'rate_limited';

/** Only a structured rate-limit code on the terminal frame proves this turn failed.
 * In particular, a tool's own 429, a message mentioning 429, or an earlier assistant attempt do not. */
export function dshTerminalRateLimit(reason: unknown): boolean {
  if (!reason || typeof reason !== 'object') return false;
  const r=reason as {kind?:unknown;error?:{code?:unknown};failure?:{code?:unknown}};
  return (r.kind==='error'||r.kind==='failed') &&
    [r.error?.code,r.failure?.code].some(code=>code==='RATE_LIMIT'||code===429||code==='429');
}

export class DshRateLimited extends Error {
  readonly code = 'rate_limited';
  readonly processExited = true;
  constructor() { super('DSH ended this turn due to provider rate limiting.'); this.name='DshRateLimited'; }
}

export type DshTurnObservation = { state: 'running' } | { state: 'idle'; completedWithoutDeliverable?: true } | { state: 'completed'; text: string }
  | { state: 'failed'; reason: DshTerminalFailure };

export class DshImageInputRejected extends Error {
  readonly code = 'image_unscreenable';
  // We only surface this after a refused submission or a journaled end for this turn.
  readonly processExited = true;
  constructor() { super('DSH image input rejected (image_unscreenable)'); this.name = 'DshImageInputRejected'; }
}

type DshMessageSource = { readonly kind?: string; readonly form?: unknown; readonly summary?: unknown };

// DSH V4 can encode trusted host context as a user-role message. Do not infer host provenance
// from the text. Require the observed notice shape for in-turn tool and repeat notices.
const dshHostContextKinds = new Set(['agent-instructions', 'runtime-context', 'skill-catalog', 'time-context',
  'ptc-mode', 'compact-checkpoint', 'subagent-settled']);

export function isDshHostContext(source: DshMessageSource | undefined): boolean {
  return !!source && (dshHostContextKinds.has(source.kind ?? '')
    || ((source.kind === 'tool-jobs' || source.kind === 'repeat-tool-reminder')
      && source.form === 'notice' && typeof source.summary === 'string'));
}

// The desktop returns newest-first event frames; history messages are not trusted as failure statuses.
type WaitEvent = {
  readonly type?: string;
  readonly kind?: string;
  readonly data?: {
    readonly message?: { readonly role?: string; readonly source?: DshMessageSource; readonly content?: readonly { readonly type?: string; readonly text?: unknown }[] };
    readonly reason?: unknown;
    readonly stream?: readonly { readonly chunk?: { readonly reason?: unknown } }[];
  };
};
type WaitValue = {
  readonly reason: 'idle' | 'input-required' | 'timeout';
  readonly output: { readonly records: readonly { readonly event?: WaitEvent }[] };
};

export type DshDesktop = {
  // Resolve (idempotently create) the workspace registered over a directory, returning its id.
  workspaceFor(path: string): Promise<string>;
  requestWorktree?(sessionId: string, base: string, signal?: AbortSignal): Promise<void>;
  worktree?(sessionId: string, signal?: AbortSignal): Promise<DshWorktree | undefined>;
  // Create a session owned by a DSH workspace (so it shows under that group) or a plain directory.
  create(target: { workspaceId?: string; cwd?: string }): Promise<string>;
  moveWorktreeSession?(target: { sessionId: string; fromWorkspaceId?: string; workspaceId: string }): Promise<boolean>;
  // Queue one prompt on an existing session and return the assistant's final text, as the CLI's `final.text`.
  // Images ride in the first prompt as DSH image parts, so an image-capable model sees them directly.
  prompt(sessionId: string, text: string, signal?: AbortSignal, images?: readonly PromptImage[],
    rememberTurn?: (checkpoint: DshTurnCheckpoint) => void, observe?: {
      accepted?(checkpoint: DshTurnCheckpoint): void;
      activity?(): void;
    }): Promise<PromptText | PromptNoReply | undefined>;
  observeTurn?(sessionId: string, checkpoint?: DshTurnCheckpoint): Promise<DshTurnObservation | undefined>;
  // Whether the session is still working on a turn or has turns queued.
  running(sessionId: string): Promise<boolean>;
  // Give a workspace or a session the title the Owner sees in the DSH app. Workspace titles are unique there.
  rename?(target: { workspaceId: string } | { sessionId: string }, title: string): Promise<void>;
  // The session's latest assistant reply, when it has one that can be shown.
  lastReply?(sessionId: string): Promise<string | undefined>;
  // Stop the session's active turn, keeping its queued input.
  cancel?(sessionId: string): Promise<void>;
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
/** DSH answered and refused the request, as opposed to a request whose fate is not known. */
class DshRejection extends Error {}

/** Older desktops explicitly refuse a workspace and cwd together before creating a session. */
export function unsupportedDshWorktreeGrouping(error: unknown): boolean {
  return error instanceof DshRejection
    && error.message === 'dsh session/create: session.create accepts workspaceId or cwd, not both';
}

/**
 * A refused prompt never started a turn, so the turn's end is known. Marked the way a finished CLI turn is, so the
 * caller records a failed turn instead of an unknown one that would block every later turn of the session.
 */
const refusedTurnEnded = (error: unknown) => {
  if (error instanceof DshRejection) Object.defineProperty(error, 'processExited', { value: true, enumerable: false });
  return error;
};

async function unary(port: number, secret: Buffer, endpoint: string, args: object, signal?: AbortSignal): Promise<unknown> {
  const authority = `127.0.0.1:${port}`;
  const response = await fetch(`http://${authority}/api/${endpoint}`, {
    method: 'POST', signal,
    headers: { cookie: cookie(authority, secret), 'content-type': 'application/json', host: authority },
    body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: endpoint,
      payload: { args } }),
  });
  const envelope = await response.json() as { result?: { ok?: boolean; value?: unknown; error?: { message?: string } } };
  if (envelope.result?.ok !== true) throw new DshRejection(`dsh ${endpoint}: ${envelope.result?.error?.message ?? response.status}`);
  return envelope.result.value;
}

type FinalReply = { text: string } | DshTerminalFailure | 'none' | 'reasoning_echo' | 'interrupted';
const isTurnEnd = (record: WaitValue['output']['records'][number]) =>
  (record.event?.type ?? record.event?.kind) === 'turn/end';
const imageRejectionCode = (value: unknown) => typeof value === 'string' && /\bimage_unscreenable\b/i.test(value);
function imageFailure(reason: unknown): boolean {
  if (!reason || typeof reason !== 'object') return false;
  const record = reason as { error?: unknown; failure?: unknown };
  return [record.error, record.failure].some(error => {
    if (typeof error === 'string') return imageRejectionCode(error);
    if (!error || typeof error !== 'object') return false;
    const { code, message } = error as { code?: unknown; message?: unknown };
    return imageRejectionCode(code) || imageRejectionCode(message);
  });
}

function finalReply(records: WaitValue['output']['records']): FinalReply {
  const kind = (event: WaitEvent | undefined) => event?.type ?? event?.kind;
  const end = records.find(isTurnEnd)?.event;
  const terminal = end?.data?.reason;
  if (imageFailure(terminal)) return 'image_unscreenable';
  if (dshTerminalRateLimit(terminal)) return 'rate_limited';
  // An explicit terminal result wins. Some builds omit the error details from their terminal
  // frame, while the latest attempt of the same turn still has the provider rejection.
  const result = terminal && typeof terminal === 'object'
    ? terminal as { kind?: string; error?: unknown; failure?: unknown } : undefined;
  if (!end || (!result?.error && !result?.failure && result?.kind !== 'completed')) {
    const attempt = records.find(({ event }) => kind(event) === 'assistant/attempt')?.event;
    if (Array.isArray(attempt?.data?.stream) && attempt.data.stream.some(part => imageFailure(part?.chunk?.reason))) return 'image_unscreenable';
  }
  // Records arrive newest first; the last assistant message of the turn is the first assistant record here.
  const message = records.find(record => record.event?.data?.message?.role === 'assistant')?.event?.data?.message;
  // A turn that stopped right after asking for a tool never got to answer: the model call failed, typically because
  // the provider takes one request at a time and another department's session was using it.
  if (message?.content?.at(-1)?.type === 'tool-call') return 'interrupted';
  const joined = (type: string) => (message?.content ?? []).filter(part => part.type === type && typeof part.text === 'string')
    .map(part => part.text as string).join('');
  const text = joined('text'), reasoning = joined('reasoning');
  if (!text.trim()) return 'none';
  // Some models copy their whole reasoning into the visible reply and stop. That is the model talking to itself,
  // not an answer for the Owner.
  const plain = (value: string) => value.replace(/\s+/g, ' ').trim();
  if (reasoning && plain(reasoning) === plain(text)) return 'reasoning_echo';
  return { text };
}

const promptDigest = (text: string) => createHash('sha256').update(text).digest('hex');

function framesForTurn(records: WaitValue['output']['records'], turn: DshTurnCheckpoint) {
  // Frames are newest first. A user message newer than ours separates its answers from ours.
  const messages = records.map(record => record.event?.data?.message);
  const own = messages.findIndex(message => message?.role === 'user' && !isDshHostContext(message.source) && promptDigest(
    (message.content ?? []).filter(part => part.type === 'text').map(part => part.text).join(''),
  ) === turn.promptDigest);
  if (own < 0) return;
  const newerUser = messages.slice(0, own).findLastIndex(message => message?.role === 'user' && !isDshHostContext(message.source));
  return { records: records.slice(newerUser + 1, own), superseded: newerUser >= 0 };
}

function replyForTurn(records: WaitValue['output']['records'], turn: DshTurnCheckpoint) {
  const exact = framesForTurn(records, turn);
  // A user message proves admission, not completion. The journal may be truncated even if
  // the whole session is now idle. Never borrow the next user's end or trust a partial reply.
  if (!exact?.records.some(isTurnEnd)) return;
  return { reply: finalReply(exact.records), superseded: exact.superseded };
}

const replyAgain = '你上一条只写了自己的思考过程，他看不到也看不懂。不要再写思考，需要查的先查完，然后直接写要对他说的话。';
const carryOn = '刚才模型那边忙，这一轮没做完就断了。接着把它做完，然后直接回复。';
/** Waits before asking an interrupted turn to carry on: the provider is usually busy with another session's turn. */
export const interruptedBackoffMs = [15_000, 30_000, 45_000, 60_000, 60_000, 60_000];

// Connect to a running DSH desktop app, or return null when none is reachable (no app, no secret, no auth).
// `totalMs` bounds the whole prompt-and-wait round trip.
export async function connectDshDesktop(
  options: { home?: string; totalMs?: number; discover?: () => Promise<number[]>; backoffMs?: readonly number[] } = {},
): Promise<DshDesktop | undefined> {
  const home = options.home ?? dshHome();
  const totalMs = options.totalMs ?? 8 * 60_000;
  const secret = await readSecret(home);
  if (!secret) return undefined;
  let port: number | undefined;
  for (const candidate of await (options.discover ?? listenPorts)()) {
    // modelCatalog is a cheap no-arg read that also proves the forged cookie authenticates on this port.
    try { await unary(candidate, secret, 'session/modelCatalog', {}); port = candidate; break; } catch { /* not the app */ }
  }
  if (port === undefined) return undefined;

  const call = (endpoint: string, request?: unknown, signal?: AbortSignal) => unary(port, secret, endpoint, request === undefined ? {} : { request }, signal);
  return {
    async workspaceFor(path) {
      const value = await call('workspace/create', { path }) as { workspace: { workspaceId: string } };
      return value.workspace.workspaceId;
    },
    async rename(target, title) {
      if ('workspaceId' in target) await call('workspace/rename', { workspaceId: target.workspaceId, title });
      else await call('session/rename', { sessionId: target.sessionId, title });
    },
    async create(target) {
      const value = await call('session/create', target) as { sessionId: string };
      return value.sessionId;
    },
    async moveWorktreeSession(target) {
      const value = await call('workspace/moveWorktreeSession', target) as { moved: boolean };
      return value.moved;
    },
    async requestWorktree(sessionId, base, signal) {
      await unary(port, secret, 'forgePanel/requestWorktree', { sessionId, from: base }, signal)
        .catch(error => { throw refusedTurnEnded(error); });
    },
    async worktree(sessionId, signal) {
      const projected = await call('session/projections', { sessionId }, signal) as
        { values?: { forgeWorktree?: Partial<DshWorktree> | null; workingDirectory?: unknown } } | null;
      const tree=projected?.values?.forgeWorktree;
      const cwd=projected?.values?.workingDirectory;
      if (typeof tree?.path !== 'string' || typeof cwd !== 'string' || cwd !== tree.path
        || typeof tree.branch !== 'string' || typeof tree.repositoryRoot !== 'string'
        || typeof tree.baseCommit !== 'string' || !/^[a-f0-9]{40,64}$/.test(tree.baseCommit)) return;
      return {path:tree.path,branch:tree.branch,baseCommit:tree.baseCommit,repositoryRoot:tree.repositoryRoot};
    },
    async lastReply(sessionId) {
      const wait = await call('session/wait', { sessionId, timeoutMs: 1000, maxMessages: 1 }) as WaitValue;
      if (wait.reason !== 'idle') return undefined;
      const reply = finalReply(wait.output.records);
      return typeof reply === 'object' ? reply.text : undefined;
    },
    async cancel(sessionId) { await call('session/cancel', { sessionId }); },
    async running(sessionId) {
      // `active` only means the app has the session loaded (any session opened since it started); it is not a turn.
      const state = await call('session/state', { sessionId }) as { running?: boolean; queue?: unknown[] | null };
      return state.running === true || (state.queue?.length ?? 0) > 0;
    },
    async observeTurn(sessionId, checkpoint) {
      const state = await call('session/state', { sessionId }) as { running?: boolean; queue?: unknown[] | null };
      if (state.running === true || (state.queue?.length ?? 0) > 0) return { state: 'running' };
      if (!checkpoint) return { state: 'idle' };
      const wait = await call('session/wait', { sessionId, timeoutMs: 1000, afterSeq: checkpoint.afterSeq }) as WaitValue;
      if (wait.reason !== 'idle') return undefined;
      const matched = replyForTurn(wait.output.records, checkpoint);
      if (!matched) return undefined;
      const reply = matched.reply;
      if (reply === 'image_unscreenable'||reply==='rate_limited') return { state: 'failed', reason: reply };
      return typeof reply === 'object' ? { state: 'completed', text: reply.text } : { state: 'idle' };
    },
    async prompt(sessionId, text, signal, images = [], rememberTurn, observe) {
      const readState = async () => (await call('session/state', { sessionId }, signal)
        .catch(error => { throw refusedTurnEnded(error); })) as { cursor: number; running?: boolean; queue?: unknown[] | null };
      const isBusy = (state: Awaited<ReturnType<typeof readState>>) => state.running === true || (state.queue?.length ?? 0) > 0;
      const submit = async (content: string, attached: readonly PromptImage[] = [], expectedCursor?: number) => {
        const before = await readState();
        if (expectedCursor !== undefined && (before.cursor !== expectedCursor || isBusy(before))) return;
        const requestId = randomUUID();
        // A repeated prompt or a later human turn must not pass as this request after a daemon restart.
        const submitted = content + '\n\n[Perpetua 本轮回执标识：' + requestId + ']';
        if (!Number.isSafeInteger(before.cursor) || before.cursor < 0) throw new Error('DSH did not provide a valid session cursor');
        const checkpoint = { afterSeq: before.cursor, promptDigest: promptDigest(submitted) };
        rememberTurn?.(checkpoint);
        const admission = await call('session/prompt', { requestId, sessionId, mode: 'queue',
          content: [{ type: 'text', text: submitted },
            ...attached.map(image => ({ type: 'image', mediaType: image.mime, data: Buffer.from(image.data).toString('base64') }))] }, signal)
          .catch(error => {
            if (error instanceof DshRejection && imageRejectionCode(error.message)) throw new DshImageInputRejected();
            throw refusedTurnEnded(error);
          });
        // Successful transport alone does not prove an admission. For older
        // response shapes, the existing exact journal checks still apply.
        if (admission && typeof admission === 'object' && (admission as { accepted?: unknown }).accepted === true)
          observe?.accepted?.(checkpoint);
        return checkpoint;
      };
      let turn = await submit(text, images), askedAgain = false, interruptions = 0, observedActivity = false;
      if (!turn) return undefined;
      const markActivity = (wait: WaitValue, checkpoint: DshTurnCheckpoint) => {
        if (!observe?.activity || observedActivity || !Array.isArray(wait.output?.records)) return;
        const exact = framesForTurn(wait.output.records, checkpoint);
        // A matched queue entry alone, a session-wide busy bit or a later user's
        // assistant event cannot prove this prompt actually ran.
        if (!exact?.records.some(({ event }) => {
          const tag = event?.type ?? event?.kind;
          return tag === 'assistant/attempt' || (event?.data?.message?.role === 'assistant'
            && (event.data.message.content?.length ?? 0) > 0);
        })) return;
        observedActivity = true;
        observe.activity();
      };
      const retryFrom = async (previous: DshTurnCheckpoint, content: string, delay: number) => {
        const baseline = await readState();
        if (isBusy(baseline) || !Number.isSafeInteger(baseline.cursor) || baseline.cursor < 0) return;
        // A new turn might already have finished between the previous wait and this snapshot.
        const confirm = await call('session/wait', { sessionId, timeoutMs: 1000, afterSeq: previous.afterSeq }, signal) as WaitValue;
        if (confirm.reason !== 'idle' || replyForTurn(confirm.output.records, previous)?.superseded !== false) return;
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        signal?.throwIfAborted();
        return submit(content, [], baseline.cursor);
      };
      const deadline = Date.now() + totalMs;
      while (Date.now() < deadline) {
        const wait = await call('session/wait',
          { sessionId, timeoutMs: Math.min(waitPollMs, Math.max(1000, deadline - Date.now())), afterSeq: turn.afterSeq },
          signal) as WaitValue;
        markActivity(wait, turn);
        if (wait.reason === 'idle') {
          const own = replyForTurn(wait.output.records, turn);
          if (!own) return undefined;
          const { reply, superseded } = own;
          if (reply === 'image_unscreenable') throw new DshImageInputRejected();
          if (reply === 'rate_limited') throw new DshRateLimited();
          if (typeof reply === 'object') return { text: reply.text, sessionId };
          // Ask once for the actual answer in the same conversation; a second miss ends the turn without a reply.
          if (reply === 'reasoning_echo' && !superseded && !askedAgain) {
            askedAgain = true;
            const next = await retryFrom(turn, replyAgain, 0);
            if (next) { turn = next; continue; }
          }
          if (reply === 'interrupted' && !superseded && interruptions < (options.backoffMs ?? interruptedBackoffMs).length
            && Date.now() + (options.backoffMs ?? interruptedBackoffMs)[interruptions] < deadline) {
            const next = await retryFrom(turn, carryOn, (options.backoffMs ?? interruptedBackoffMs)[interruptions++]!);
            if (next) { turn = next; continue; }
          }
          return { noReply: true, sessionId };
        }
        if (wait.reason === 'input-required') return undefined;
      }
      // The cancel request is session-wide. Only this submission's terminal frame proves
      // that its outcome is known; global idleness is not a receipt.
      let stopped: ReturnType<typeof replyForTurn>;
      try {
        await call('session/cancel', { sessionId });
        const wait = await call('session/wait', { sessionId, timeoutMs: 10_000, afterSeq: turn.afterSeq }) as WaitValue;
        if (wait.reason === 'idle') stopped = replyForTurn(wait.output.records, turn);
      } catch { /* the stop is not confirmed */ }
      if (!stopped) return undefined;
      if (stopped.reply === 'image_unscreenable') throw new DshImageInputRejected();
      if (stopped.reply === 'rate_limited') throw new DshRateLimited();
      return typeof stopped.reply === 'object' ? { text: stopped.reply.text, sessionId } : { noReply: true, sessionId };
    },
  };
}

// Checks of earlier turns run every minute: reuse one connection (or one miss) for a short while instead of
// scanning listening ports each time.
const connectionReuseMs = 60_000;
let shared: { at: number; desktop: Promise<DshDesktop | undefined> } | undefined;
function sharedDesktop(now = Date.now()): Promise<DshDesktop | undefined> {
  if (!shared || now - shared.at >= connectionReuseMs) shared = { at: now, desktop: connectDshDesktop({}).catch(() => undefined) };
  return shared.desktop;
}
/** Forget the shared connection, as after the app stopped answering on it. */
export function resetSharedDshDesktop() { shared = undefined; }

/** Asks the open DSH app something about a session without holding the caller up for longer than `timeoutMs`;
 * undefined when the app cannot be reached in time. */
async function askDesktop<T>(ask: (desktop: DshDesktop) => Promise<T> | undefined, timeoutMs: number): Promise<T | undefined> {
  const answer = (async () => {
    const desktop = await sharedDesktop();
    if (!desktop) return undefined;
    try { return await ask(desktop); } catch { resetSharedDshDesktop(); return undefined; }
  })();
  let timer: unknown;
  const late = new Promise<undefined>(resolve => {
    timer = setTimeout(resolve, timeoutMs);
    (timer as { unref?: () => void }).unref?.();
  });
  try { return await Promise.race([answer, late]); } finally { clearTimeout(timer as Parameters<typeof clearTimeout>[0]); }
}

/** Whether a DSH desktop session is still working on a turn: true, false, or undefined when the app cannot be
 * reached in time. */
export function dshSessionRunning(sessionId: string, timeoutMs = 5_000): Promise<boolean | undefined> {
  return askDesktop(desktop => desktop.running(sessionId), timeoutMs);
}

/** The final reply an idle DSH session gave, so a turn that finished after Perpetua stopped waiting is not lost. */
export function dshSessionLastReply(sessionId: string, timeoutMs = 5_000): Promise<string | undefined> {
  return askDesktop(desktop => desktop.lastReply?.(sessionId), timeoutMs);
}

/** Ask DSH to stop a session's turn that ran past any limit. Resolves true once DSH accepted the stop. */
export async function stopDshSession(sessionId: string, timeoutMs = 5_000): Promise<boolean> {
  return (await askDesktop(async desktop => { if (!desktop.cancel) return false; await desktop.cancel(sessionId); return true; }, timeoutMs)) === true;
}

/** Inspect one engineering turn without sending or repeating a prompt. */
export function dshObserveTurn(sessionId: string, checkpoint?: DshTurnCheckpoint): Promise<DshTurnObservation | undefined> {
  return askDesktop(desktop => desktop.observeTurn?.(sessionId, checkpoint), 5_000);
}

/** Read the original Desktop session's recorded checkout without resuming it. */
export function dshReadWorktree(sessionId: string): Promise<DshWorktree | undefined> {
  return askDesktop(desktop => desktop.worktree?.(sessionId), 5_000);
}

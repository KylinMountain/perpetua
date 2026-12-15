import { withoutProviderStamp } from './provider-stamp.js';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { zstdDecompressSync } from 'node:zlib';
import { dshAdapterUnavailable, dshTerminalRateLimit, isDshHostContext, type DshTurnCheckpoint, type DshTurnObservation } from './dsh-desktop.js';

const maxJournalBytes = 16 * 1024 * 1024;
const maxDecodedBytes = 64 * 1024 * 1024;
type Message = { role?: string; source?: { kind?: string; form?: unknown; summary?: unknown }; content?: Array<{ type?: string; text?: string }> };
type Frame = {
  seq: number; type: string; id?: string; version?: number;
  data?: Message & { turn?: number; step?: number; message?: Message; reason?: unknown;
    stream?: Array<{ chunk?: { type?: string; usage?: Record<string,unknown>; reason?: unknown } }> };
};

/** Find one standard Zstandard frame (RFC 8878 §3.1); libzstd still validates/decodes it.
 * Never ask Node's one-shot decoder to consume a following, potentially torn append. */
function endOfZstdFrame(bytes: Buffer, start: number): number {
  if (start + 5 > bytes.length || bytes.readUInt32LE(start) !== 0xfd2fb528)
    throw new Error('invalid DSH journal frame');
  const descriptor = bytes[start + 4]!;
  const singleSegment = (descriptor & 0x20) !== 0;
  const contentSizeFlag = descriptor >>> 6;
  const contentSizeBytes = contentSizeFlag ? 1 << contentSizeFlag : Number(singleSegment);
  const dictionaryIdBytes = [0, 1, 2, 4][descriptor & 3]!;
  let cursor = start + 5 + Number(!singleSegment) + dictionaryIdBytes + contentSizeBytes;
  for (;;) {
    if (cursor + 3 > bytes.length) throw new Error('incomplete DSH journal block');
    const block = bytes.readUIntLE(cursor, 3);
    const kind = (block >>> 1) & 3;
    if (kind === 3) throw new Error('invalid DSH journal block');
    cursor += 3 + (kind === 1 ? 1 : block >>> 3);
    if (block & 1) {
      cursor += (descriptor & 4) ? 4 : 0;
      if (cursor > bytes.length) throw new Error('incomplete DSH journal frame');
      return cursor;
    }
  }
}

function* frames(bytes: Buffer, compressed: boolean): Generator<Frame> {
  let text = '', decoded = 0, cursor = 0;
  const utf8 = new StringDecoder('utf8');
  while (cursor < bytes.length) {
    let block: Buffer;
    if (!compressed) { block = bytes; cursor = bytes.length; }
    else {
      const end = endOfZstdFrame(bytes, cursor);
      block = zstdDecompressSync(bytes.subarray(cursor, end), { maxOutputLength: maxDecodedBytes - decoded });
      cursor = end;
    }
    decoded += block.length;
    if (decoded >= maxDecodedBytes) throw new Error('DSH journal exceeds read limit');
    text += utf8.write(block);
    let end: number;
    while ((end = text.indexOf('\n')) >= 0) {
      const line = text.slice(0, end); text = text.slice(end + 1);
      if (line) yield JSON.parse(line) as Frame;
    }
  }
  if (text || utf8.end()) throw new Error('incomplete DSH journal line');
}

function content(message: Message, type: string) {
  return (message.content ?? []).filter(part => part.type === type && typeof part.text === 'string').map(part => part.text).join('');
}

function reasonFields(reason: unknown): { kind?: string; error?: unknown; failure?: unknown } {
  return reason && typeof reason === 'object' ? reason as { kind?: string; error?: unknown; failure?: unknown } : {};
}

function imageRejection(value: unknown): boolean {
  if (typeof value === 'string') return /\bimage_unscreenable\b/i.test(value);
  if (!value || typeof value !== 'object') return false;
  const item = value as { code?: unknown; message?: unknown };
  return [item.code, item.message].some(field => typeof field === 'string' && imageRejection(field));
}

function typedImageFailure(reason: unknown): boolean {
  const fields = reasonFields(reason);
  return imageRejection(reason) || [fields.error, fields.failure].some(imageRejection);
}

// This is a session-capacity rejection, not a quota 429. Never infer it from a turn
// number, a tool response, or prose mentioning the provider's current limit.
function sessionTurnLimit(error: unknown): boolean {
  const value=error as {code?:unknown;message?:unknown}|null;
  const code='session_turn_limit_exceeded', prefix='sun API error (400): ';
  if (value?.code===code) return true;
  if (typeof value?.message!=='string' || !value.message.startsWith(prefix)) return false;
  try { return JSON.parse(value.message.slice(prefix.length))?.code===code; }
  catch { return false; }
}

// Only a complete V4 first step may prove that a fresh session is safe. Keep
// constant state even on long turns. A new/unknown frame invalidates the proof.
type FirstStep = 'start'|'attempt'|'end'|'refused'|undefined;
function advanceFirstStep(at:FirstStep, event:Frame, turn:number, admitted:boolean):FirstStep {
  const data=event.data;
  if (!at || (data?.turn!==undefined && data.turn!==turn)) return;
  if (event.type==='agent/inbox/spliced' || event.type==='user/message')
    return at==='start'||at==='attempt' ? at : undefined;
  if (data?.turn!==turn || data.step!==1) return;
  if (at==='start' && event.type==='step/start') return 'attempt';
  if (at==='attempt' && admitted && event.type==='assistant/attempt') {
    const stream=data.stream;
    if (!Array.isArray(stream) || stream.length!==2) return;
    const usage=stream[0]?.chunk, finish=stream[1]?.chunk;
    if (usage?.type!=='usage' || usage.usage?.totalTokens!==0 ||
        Object.entries(usage.usage).some(([key,value])=>/tokens$/i.test(key) && value!==0)) return;
    const reason=reasonFields(finish?.reason);
    // Some V4 streams carry just the error kind. If details are present, they
    // must agree with the structured turn/end refusal; never prefer one over the other.
    if (finish?.type==='finish' && reason.kind==='error' && reason.failure===undefined &&
        !dshAdapterUnavailable(reason) && !dshTerminalRateLimit(reason) && !typedImageFailure(reason) &&
        (reason.error===undefined || sessionTurnLimit(reason.error))) return 'end';
  }
  if (at==='end' && event.type==='step/end') return 'refused';
}

type LiveJournalActivity = { readonly minimumSeq: number };

function exactReceipt(events: Generator<Frame>, id: string, checkpoint: DshTurnCheckpoint,
  live?: LiveJournalActivity): DshTurnObservation | undefined {
  const header = events.next().value as Frame | undefined;
  if (header?.type !== 'session' || header.version !== 4 || header.id !== id) return;
  let turn: number | undefined, users = 0, ours = false, answer: Message | undefined, finals: string[] = [];
  let lastAttemptImageRejected = false, priorSeq = -1, expected = checkpoint.afterSeq + 1;
  let activity = false, ambiguousActivity = false;
  let firstStep:FirstStep;
  for (const event of events) {
    if (!Number.isSafeInteger(event.seq) || event.seq <= priorSeq) return;
    priorSeq = event.seq;
    if (event.seq <= checkpoint.afterSeq) continue;
    if (event.seq !== expected++) return; // A missing frame could hide another user message.
    const data = event.data;
    if (turn!==undefined && event.type!=='turn/end') firstStep=advanceFirstStep(firstStep,event,turn,ours);
    if (event.type === 'turn/start') {
      firstStep='start';
      if (ours) return; // Matching admission without that turn's end is never an outcome.
      turn = Number.isSafeInteger(data?.turn) ? data!.turn : undefined;
      users = 0; ours = false; answer = undefined; lastAttemptImageRejected = false; finals = [];
      activity = false; ambiguousActivity = false;
    } else if (turn !== undefined && event.type === 'user/message') {
      const message = data?.message ?? data;
      if (message?.role !== 'user') { ambiguousActivity = true; continue; }
      if (isDshHostContext(message.source)) continue;
      users++;
      if (data?.turn !== undefined && data.turn !== turn) ambiguousActivity = true;
      if (createHash('sha256').update(content(message, 'text')).digest('hex') === checkpoint.promptDigest) {
        // The Perpetua prompt includes a unique receipt ID. A repeated match is ambiguous.
        if (ours) return;
        ours = true;
      }
    } else if (ours && turn !== undefined && event.type === 'assistant/attempt') {
      if (data?.turn !== turn) ambiguousActivity = true;
      else {
        activity ||= Array.isArray(data.stream) && data.stream.length > 0;
        lastAttemptImageRejected = Array.isArray(data.stream)
          && data.stream.some(part => typedImageFailure(part?.chunk?.reason));
      }
    } else if (ours && turn !== undefined && event.type === 'assistant/message') {
      if (data?.turn !== turn || data.message?.role !== 'assistant') ambiguousActivity = true;
      else {
        answer = data.message;
        activity ||= Array.isArray(answer.content) && answer.content.length > 0;
        // A text-only message is an answer. More than one appears when a host notice (a finished
        // background job) continues the turn after the real answer; keep them all, in order.
        if (Array.isArray(answer.content) && answer.content.length && answer.content.every(part => part?.type !== 'tool-call')
          && content(answer, 'text').trim()) finals.push(content(answer, 'text'));
      }
    } else if (turn !== undefined && data?.turn === turn && event.type === 'turn/end') {
      if (ours) {
        if (users !== 1) return; // A mixed user turn is ambiguous, even if the assistant completed.
        const reason = reasonFields(data.reason);
        const text = answer && (finals.length > 1 && answer.content?.at(-1)?.type === 'text' ? finals.join('\n\n') : content(answer, 'text'));
        const plain = (value: string) => value.trim().replace(/\s+/g, ' ');
        if (reason.kind === 'completed') {
          return text?.trim() && plain(text) !== plain(content(answer!, 'reasoning'))
            && answer!.content?.at(-1)?.type === 'text' ? { state: 'completed', text: withoutProviderStamp(text) } : { state: 'idle', completedWithoutDeliverable: true };
        }
        if (dshAdapterUnavailable(data.reason)) return { state:'idle',adapterUnavailable:true };
        if (dshTerminalRateLimit(data.reason)) return { state:'failed',reason:'rate_limited' };
        if (typedImageFailure(data.reason) || (!reason.error && !reason.failure && lastAttemptImageRejected))
          return { state: 'failed', reason: 'image_unscreenable' };
        if (reason.kind==='error' && sessionTurnLimit(reason.error))
          return {state:'idle',turnLimit:!ambiguousActivity && reason.failure===undefined && firstStep==='refused'
            ? 'before_work' : 'uncertain'};
        // The matched local prefix ends here. A later unrelated crash or torn append cannot undo this receipt.
        return { state: 'idle' };
      }
      turn = undefined;
    } else if (ours && turn !== undefined && event.type === 'turn/end') ambiguousActivity = true;
  }
  // Only the clean, whole read of the same in-flight turn supports activity.
  // Never reuse a partial reply, or let it settle exit/release/retry.
  if (live && turn !== undefined && ours && users === 1 && activity && !ambiguousActivity
    && priorSeq >= live.minimumSeq) return { state: 'running' };
}

/** Recover a checkpointed reply from the same user's DSH journal. Callers with a positive live Desktop wait can
 * explicitly ask for in-flight activity too. No process launch, credential, submission, or inference from missing logs. */
export async function readDshJournalTurn(id: string, checkpoint?: DshTurnCheckpoint,
  home = process.env.DSH_HOME || join(homedir(), '.dsh'), live?: LiveJournalActivity): Promise<DshTurnObservation | undefined> {
  if (!/^session-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) || !checkpoint
      || !Number.isSafeInteger(checkpoint.afterSeq) || checkpoint.afterSeq < 0 || !/^[0-9a-f]{64}$/.test(checkpoint.promptDigest)) return;
  try {
    const root = await realpath(join(home, 'sessions'));
    const matches: string[] = [];
    for (const workspace of await readdir(root, { withFileTypes: true })) {
      if (!workspace.isDirectory()) continue;
      const directory = join(root, workspace.name, id);
      const entry = await lstat(directory).catch(error => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (!entry?.isDirectory() || await realpath(directory) !== directory) continue;
      const logs = await readdir(directory, { withFileTypes: true });
      const generations = logs.filter(item => item.isFile() && /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(item.name));
      const current = generations.filter(item => /^session\.v4\.jsonl(?:\.zstd)?$/.test(item.name));
      if (generations.some(item => Number(item.name.match(/\.v(\d+)\./)?.[1] ?? 0) > 4)) return;
      matches.push(...current.map(item => join(directory, item.name)));
    }
    if (matches.length !== 1) return;
    const path = matches[0]!;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size <= 0) return;
      // Keep memory bounded without refusing a known receipt solely because the later file grew.
      const bytes = Buffer.alloc(Math.min(stat.size, maxJournalBytes));
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== bytes.length) return;
      const result = exactReceipt(frames(bytes, path.endsWith('.zstd')), id, checkpoint,
        stat.size <= maxJournalBytes ? live : undefined);
      // A terminal is stable regardless of what follows. Open activity requires a
      // complete snapshot; if the file grew during the read, wait for another probe.
      if (result?.state === 'running' && (await file.stat()).size !== stat.size) return;
      return result;
    } finally { await file.close(); }
  } catch { return undefined; }
}

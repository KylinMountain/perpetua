import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { zstdDecompressSync } from 'node:zlib';
import { dshTerminalRateLimit, type DshTurnCheckpoint, type DshTurnObservation } from './dsh-desktop.js';

const maxJournalBytes = 16 * 1024 * 1024;
const maxDecodedBytes = 64 * 1024 * 1024;
// DSH represents these host/tool injections as user-role frames. Other sources still
// count as potentially independent input rather than silently weakening the match.
const injectedDshContext = new Set(['agent-instructions', 'runtime-context', 'skill-catalog', 'time-context', 'ptc-mode', 'compact-checkpoint', 'subagent-settled']);

type Message = { role?: string; source?: { kind?: string; form?: unknown; summary?: unknown }; content?: Array<{ type?: string; text?: string }> };
type Frame = {
  seq: number; type: string; id?: string; version?: number;
  data?: Message & { turn?: number; message?: Message; reason?: unknown;
    stream?: Array<{ chunk?: { reason?: unknown } }> };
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

function isHostContext(source: Message['source']): boolean {
  if (!source) return false;
  if (injectedDshContext.has(source.kind ?? '')) return true;
  // DSH V4 stores a tool-job settlement notice as a user-role frame even though
  // it came from the host inbox. Only the observed notice shape is exempt.
  return source.kind === 'tool-jobs' && source.form === 'notice' && typeof source.summary === 'string';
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

function exactReceipt(events: Generator<Frame>, id: string, checkpoint: DshTurnCheckpoint): DshTurnObservation | undefined {
  const header = events.next().value as Frame | undefined;
  if (header?.type !== 'session' || header.version !== 4 || header.id !== id) return;
  let turn: number | undefined, users = 0, ours = false, answer: Message | undefined;
  let lastAttemptImageRejected = false, priorSeq = -1, expected = checkpoint.afterSeq + 1;
  for (const event of events) {
    if (!Number.isSafeInteger(event.seq) || event.seq <= priorSeq) return;
    priorSeq = event.seq;
    if (event.seq <= checkpoint.afterSeq) continue;
    if (event.seq !== expected++) return; // A missing frame could hide another user message.
    const data = event.data;
    if (event.type === 'turn/start') {
      if (ours) return; // Matching admission without that turn's end is never an outcome.
      turn = data?.turn;
      users = 0; ours = false; answer = undefined; lastAttemptImageRejected = false;
    } else if (turn !== undefined && event.type === 'user/message') {
      const message = data?.message ?? data;
      if (message?.role !== 'user' || isHostContext(message.source)) continue;
      users++;
      if (createHash('sha256').update(content(message, 'text')).digest('hex') === checkpoint.promptDigest) {
        // The Perpetua prompt includes a unique receipt ID. A repeated match is ambiguous.
        if (ours) return;
        ours = true;
      }
    } else if (ours && turn !== undefined && data?.turn === turn && event.type === 'assistant/attempt') {
      lastAttemptImageRejected = Array.isArray(data.stream)
        && data.stream.some(part => typedImageFailure(part?.chunk?.reason));
    } else if (ours && turn !== undefined && data?.turn === turn && event.type === 'assistant/message') {
      if (data.message?.role === 'assistant') answer = data.message;
    } else if (turn !== undefined && data?.turn === turn && event.type === 'turn/end') {
      if (ours) {
        if (users !== 1) return; // A mixed user turn is ambiguous, even if the assistant completed.
        const reason = reasonFields(data.reason);
        const text = answer && content(answer, 'text');
        const plain = (value: string) => value.trim().replace(/\s+/g, ' ');
        if (reason.kind === 'completed') {
          return text?.trim() && plain(text) !== plain(content(answer!, 'reasoning'))
            && answer!.content?.at(-1)?.type === 'text' ? { state: 'completed', text } : { state: 'idle', completedWithoutDeliverable: true };
        }
        if (dshTerminalRateLimit(data.reason)) return { state:'failed',reason:'rate_limited' };
        if (typedImageFailure(data.reason) || (!reason.error && !reason.failure && lastAttemptImageRejected))
          return { state: 'failed', reason: 'image_unscreenable' };
        // The matched local prefix ends here. A later unrelated crash or torn append cannot undo this receipt.
        return { state: 'idle' };
      }
      turn = undefined;
    }
  }
}

/** Recover a checkpointed reply from the same user's DSH journal. Never start a DSH process, use a login credential,
 * submit anything, or infer completion from an idle process or a missing log. V4 only; unsupported logs stay unknown. */
export async function readDshJournalTurn(id: string, checkpoint?: DshTurnCheckpoint,
  home = process.env.DSH_HOME || join(homedir(), '.dsh')): Promise<DshTurnObservation | undefined> {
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
      return exactReceipt(frames(bytes, path.endsWith('.zstd')), id, checkpoint);
    } finally { await file.close(); }
  } catch { return undefined; }
}

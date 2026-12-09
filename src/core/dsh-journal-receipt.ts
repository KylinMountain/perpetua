import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { zstdDecompressSync } from 'node:zlib';
import type { DshTurnCheckpoint, DshTurnObservation } from './dsh-desktop.js';

const maxJournalBytes = 16 * 1024 * 1024;
const maxDecodedBytes = 64 * 1024 * 1024;

type Message = { role?: string; source?: { kind?: string }; content?: Array<{ type?: string; text?: string }> };
type Frame = {
  seq: number; type: string; id?: string; version?: number;
  data?: Message & { turn?: number; message?: Message; reason?: { kind?: string; error?: { code?: string; message?: string } } };
};

function* frames(bytes: Buffer, compressed: boolean): Generator<Frame> {
  let text = '', decoded = 0, cursor = 0;
  const utf8 = new StringDecoder('utf8');
  while (cursor < bytes.length) {
    let block: Buffer;
    if (!compressed) { block = bytes; cursor = bytes.length; }
    else {
      // Node decompresses one Zstandard frame per call. DSH appends independent frames.
      const options = { info: true, maxOutputLength: maxDecodedBytes - decoded };
      const result = zstdDecompressSync(bytes.subarray(cursor), options) as unknown as {
        engine: { bytesWritten: number }; buffer: Buffer;
      };
      if (result.engine.bytesWritten <= 0) throw new Error('invalid DSH journal frame');
      cursor += result.engine.bytesWritten;
      block = result.buffer;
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

function exactReceipt(events: Generator<Frame>, id: string, checkpoint: DshTurnCheckpoint): DshTurnObservation | undefined {
  const header = events.next().value as Frame | undefined;
  if (header?.type !== 'session' || header.version !== 4 || header.id !== id) return;
  let turn: number | undefined, users = 0, ours = false, answer: Message | undefined;
  let result: DshTurnObservation | undefined, priorSeq = -1, expected = checkpoint.afterSeq + 1;
  for (const event of events) {
    if (!Number.isSafeInteger(event.seq) || event.seq <= priorSeq) return;
    priorSeq = event.seq;
    if (event.seq <= checkpoint.afterSeq) continue;
    if (event.seq !== expected++) return; // A missing frame could hide another user message.
    const data = event.data;
    if (event.type === 'turn/start') {
      turn = data?.turn;
      users = 0; ours = false; answer = undefined;
    } else if (turn !== undefined && event.type === 'user/message') {
      const message = data?.message ?? data;
      if (message?.role !== 'user' || message.source?.kind === 'time-context') continue;
      users++;
      if (createHash('sha256').update(content(message, 'text')).digest('hex') === checkpoint.promptDigest) {
        // The Perpetua prompt includes a unique receipt ID. A repeated match is ambiguous.
        if (ours || result) return;
        ours = true;
      }
    } else if (turn !== undefined && data?.turn === turn && event.type === 'assistant/message') {
      if (data.message?.role === 'assistant') answer = data.message;
    } else if (turn !== undefined && data?.turn === turn && event.type === 'turn/end') {
      if (ours && users === 1) {
        const reason = data.reason;
        const error = reason?.error;
        const text = answer && content(answer, 'text');
        if (reason?.kind === 'completed' && text?.trim()
            && text.trim().replace(/\s+/g, ' ') !== content(answer!, 'reasoning').trim().replace(/\s+/g, ' ')
            && answer!.content?.at(-1)?.type === 'text') result = { state: 'completed', text };
        else if (reason?.kind === 'error' && (error?.code === 'image_unscreenable'
            || /\bimage_unscreenable\b/i.test(error?.message ?? ''))) result = { state: 'failed', reason: 'image_unscreenable' };
        else result = { state: 'idle' };
      }
      turn = undefined;
    }
  }
  return result;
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
      if (!stat.isFile() || stat.size <= 0 || stat.size > maxJournalBytes) return;
      const bytes = Buffer.alloc(stat.size);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== bytes.length) return;
      return exactReceipt(frames(bytes, path.endsWith('.zstd')), id, checkpoint);
    } finally { await file.close(); }
  } catch { return undefined; }
}

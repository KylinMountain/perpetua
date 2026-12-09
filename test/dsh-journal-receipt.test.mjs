import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { readDshJournalTurn } from '../dist/core/dsh-journal-receipt.js';

const id = 'session-12345678-1234-1234-abcd-1234567890ab';
const submitted = 'fixture prompt with a unique receipt marker';
const checkpoint = { afterSeq: 9, promptDigest: createHash('sha256').update(submitted).digest('hex') };
const start = (seq = 10, turn = 3) => ({ seq, type: 'turn/start', data: { turn } });
const user = (seq = 11, text = submitted, kind = 'user') =>
  ({ seq, type: 'user/message', data: { role: 'user', source: { kind }, content: [{ type: 'text', text }] } });
const note = () => user(12, 'DSH inserted time context', 'time-context');
const reply = (seq = 13, turn = 3, text = '已完成。') => ({ seq, type: 'assistant/message',
  data: { turn, message: { role: 'assistant', content: [{ type: 'text', text }] } } });
const end = (seq = 14, turn = 3, reason = { kind: 'completed' }) => ({ seq, type: 'turn/end', data: { turn, reason } });

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-read-receipt-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const directory = join(home, 'sessions', 'fixture', id);
  await mkdir(directory, { recursive: true });
  const file = join(directory, 'session.v4.jsonl.zstd');
  const encode = (events, header = { type: 'session', id, version: 4 }) =>
    Buffer.concat([header, ...events].map(value => zstdCompressSync(Buffer.from(JSON.stringify(value) + '\n'))));
  return { home, directory, file, encode, write: (events, header) => writeFile(file, encode(events, header)),
    read: (cp = checkpoint) => readDshJournalTurn(id, cp, home) };
}

test('read-only DSH recovery uses the exact completed turn and skips only system time hints', async t => {
  const f = await fixture(t);
  await f.write([start(), user(), note(), reply(), end(), start(15, 4), user(16, 'Later real prompt'), reply(17, 4, 'Unrelated'), end(18, 4)]);
  assert.deepEqual(await f.read(), { state: 'completed', text: '已完成。' });
  assert.equal(await f.read({ ...checkpoint, promptDigest: '0'.repeat(64) }), undefined);
  await f.write([start(), user(), note(), reply(), start(15, 4), user(16, 'Later real prompt'), reply(17, 4, 'Unrelated'), end(18, 4)]);
  assert.equal(await f.read(), undefined, 'a later turn cannot finish an earlier request');
  await f.write([start(), user(), user(12, 'another real prompt folded into the same turn'), reply(), end()]);
  assert.equal(await f.read(), undefined, 'a mixed reply is not attributed to one request');
});

test('read-only DSH recovery recognizes typed failure and rejects missing, partial and foreign journals', async t => {
  const f = await fixture(t);
  await f.write([start(), user(), note(), end(13, 3, { kind: 'error', error: { code: 'image_unscreenable' } })]);
  assert.deepEqual(await f.read(), { state: 'failed', reason: 'image_unscreenable' });
  await f.write([start(), user(), end(14)]);
  assert.equal(await f.read(), undefined, 'missing events could hide an intervening prompt');
  await f.write([start(), user(), note(), reply()]);
  assert.equal(await f.read(), undefined);
  await f.write([start(), user(), reply(), end()], { type: 'session', id: 'another session', version: 4 });
  assert.equal(await f.read(), undefined);
  const partial = f.encode([start(), user(), note(), reply(), end()]).subarray(0, -4);
  await writeFile(f.file, partial);
  assert.equal(await f.read(), undefined);
  await rm(f.file);
  if (process.platform !== 'win32') await symlink(join(f.directory, 'absent'), f.file);
  assert.equal(await f.read(), undefined);
  assert.equal(await readDshJournalTurn('../not-a-session', checkpoint, f.home), undefined);
  if (process.platform !== 'win32') {
    await rm(f.file, { force: true });
    await f.write([start(), user(), note(), reply(), end()]);
    await rename(f.directory, join(f.home, 'elsewhere'));
    await symlink(join(f.home, 'elsewhere'), f.directory);
    assert.equal(await f.read(), undefined, 'the session path may not escape the journal root');
  }
});

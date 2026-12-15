import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants, zstdCompressSync } from 'node:zlib';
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

test('the accepted receipt ends at its own terminal record, not at a later torn append', async t => {
  const f = await fixture(t);
  const accepted = [start(), user(), note(), reply(), end()];
  const unrelated = zstdCompressSync(Buffer.from(JSON.stringify(start(15, 4)) + '\n'));
  await writeFile(f.file, Buffer.concat([f.encode(accepted), unrelated.subarray(0, -3)]));
  assert.deepEqual(await f.read(), { state: 'completed', text: '已完成。' });
  await f.write([...accepted, start(16, 4), user(17, 'Unrelated')]);
  assert.deepEqual(await f.read(), { state: 'completed', text: '已完成。' });
  await truncate(f.file, 16 * 1024 * 1024 + 1);
  assert.deepEqual(await f.read(), { state: 'completed', text: '已完成。' },
    'later growth past the read window cannot hide a previous attested reply');
  await f.write([start(), reply(11), user(12), end(13)]);
  assert.deepEqual(await f.read(), { state: 'idle', completedWithoutDeliverable: true }, 'an earlier assistant frame is not our answer');
  await f.write([start(), user(), note(), end(13, 3, { kind: 'cancelled' })]);
  assert.deepEqual(await f.read(), { state: 'idle' }, 'a cancelled DSH turn is not clean completion without a deliverable');
  await f.write([start(), user(), note(), end(14)]);
  assert.equal(await f.read(), undefined, 'a sequence gap before the matched end still prevents recovery');
});

test('bounded Zstandard framing retains multi-block receipts and requires their checksum', async t => {
  const f = await fixture(t);
  const largeReply = '一'.repeat(110_000);
  const compress = data => zstdCompressSync(data, { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
  const complete = compress(Buffer.from([ { type: 'session', id, version: 4 },
    start(), user(), note(), reply(13, 3, largeReply), end()
  ].map(event => JSON.stringify(event) + '\n').join('')));
  const later = compress(Buffer.from(JSON.stringify(start(15, 4)) + '\n'));
  await writeFile(f.file, Buffer.concat([complete, later.subarray(0, -2)]));
  assert.deepEqual(await f.read(), { state: 'completed', text: largeReply });
  const broken = Buffer.from(complete);
  broken[broken.length - 1] ^= 1;
  await writeFile(f.file, broken);
  assert.equal(await f.read(), undefined, 'the accepted terminal must itself come from a valid compressed frame');
});

test('typed image refusal supports provider reason variants without borrowing older attempts or unrelated ends', async t => {
  const f = await fixture(t);
  const refused = { state: 'failed', reason: 'image_unscreenable' };
  await f.write([start(), user(), end(12, 3, { kind: 'error', error: 'HTTP 400 image_unscreenable' })]);
  assert.deepEqual(await f.read(), refused);
  await f.write([start(), user(), end(12, 3, { kind: 'failed', failure: { code: 'image_unscreenable' } })]);
  assert.deepEqual(await f.read(), refused);
  const attempt = (seq, why, turn = 3) => ({ seq, type: 'assistant/attempt',
    data: { turn, stream: [{ chunk: { reason: why } }] } });
  const image = { failure: { code: 'image_unscreenable' } };
  const ordinary = { error: 'other model error' };
  await f.write([start(), user(), attempt(12, image), end(13, 3, { kind: 'error' })]);
  assert.deepEqual(await f.read(), refused);
  await f.write([start(), user(), attempt(12, image), attempt(13, ordinary), end(14, 3, { kind: 'error' })]);
  assert.deepEqual(await f.read(), { state: 'idle' }, 'only the last attempt can explain a detail-free terminal failure');
  await f.write([start(), user(), attempt(12, image), reply(13), end(14)]);
  assert.deepEqual(await f.read(), { state: 'completed', text: '已完成。' });
  await f.write([start(), user(), attempt(12, image, 2), end(13, 3, { kind: 'error' })]);
  assert.deepEqual(await f.read(), { state: 'idle' }, 'an attempt from a different turn cannot classify ours');
  await f.write([start(), user(), attempt(12, image)]);
  assert.equal(await f.read(), undefined, 'an attempt cannot prove the turn stopped');
});


test('a completed writing turn still has one initiating user prompt despite DSH workspace and tool context', async t => {
  const f = await fixture(t);
  const context = [
    user(12, 'workspace instructions', 'agent-instructions'),
    user(13, 'runtime context', 'runtime-context'),
    user(14, 'available skills', 'skill-catalog'),
    user(15, 'time hint', 'time-context'),
    user(16, '', 'ptc-mode'),
  ];
  context[4].data.content = [{ type: 'image' }];
  const tail = [reply(17, 3, '稿件已写完。'), end(18)];
  await f.write([start(), user(), ...context, ...tail]);
  assert.deepEqual(await f.read(), { state: 'completed', text: '稿件已写完。' });
  await f.write([start(), user(), ...context.slice(0, 4), user(16, 'another request', 'unfamiliar-source'), ...tail]);
  assert.equal(await f.read(), undefined, 'unknown sources must not be discarded as generated context');
});

test('a working-directory change notice does not count as a second human message', async t => {
  const f = await fixture(t);
  await f.write([start(), user(), user(12, 'The working directory changed from "/a" to "/b".', 'working-directory'),
    user(13, 'runtime context', 'runtime-context'), end(14, 3, { kind: 'max-tokens' })]);
  assert.deepEqual(await f.read(), { state: 'idle' }, 'a turn cut off at max tokens still ended');
});

test('a DSH compaction checkpoint does not count as a second human message', async t => {
  const f = await fixture(t);
  await f.write([start(), user(), user(12, 'Generated history checkpoint', 'compact-checkpoint'), reply(), end()]);
  assert.deepEqual(await f.read(), { state: 'completed', text: '已完成。' });
  await f.write([start(), user(), user(12, 'Generated history checkpoint', 'compact-checkpoint'),
    user(13, 'real follow-up'), reply(14), end(15)]);
  assert.equal(await f.read(), undefined, 'an actual second human message is still ambiguous');
});

test('a real V4 writer shape with two subagent settlement notices keeps its exact terminal reply', async t => {
  const f = await fixture(t);
  const settled = seq => user(seq, 'Generated subagent completion notification', 'subagent-settled');
  const final = '{"title":"A finished draft"}';
  await f.write([start(), user(), note(), settled(13), settled(14), reply(15, 3, final), end(16)]);
  assert.deepEqual(await f.read(), { state: 'completed', text: final });
  await f.write([start(), user(), note(), settled(13), user(14, 'A genuinely separate request'), reply(15, 3, final), end(16)]);
  assert.equal(await f.read(), undefined, 'a real second request still prevents attribution');
});

test('the exact DSH review survives a host tool-job notice, but not a second real input', async t => {
  const f = await fixture(t);
  const jobs = user(14, 'Host: a background tool job has settled', 'tool-jobs');
  jobs.data.source = { kind: 'tool-jobs', form: 'notice', summary: 'Tool settlement summary' };
  const splice = { seq: 12, type: 'agent/inbox/spliced', data: { target: 'current', start: 0 } };
  const step = { seq: 13, type: 'step/start', data: { turn: 3 } };
  const final = '已审稿，结论见下。';
  await f.write([start(), user(), splice, step, jobs, reply(15, 3, final), end(16)]);
  assert.deepEqual(await f.read(), { state: 'completed', text: final });
  await f.write([start(), user(), splice, step, jobs, user(15, 'Actually, review a different article'), reply(16, 3, final), end(17)]);
  assert.equal(await f.read(), undefined, 'a real second user message still prevents attribution');
  await f.write([start(), user(), splice, step, user(14, 'Unrecognized provenance', 'tool-jobs'), reply(15, 3, final), end(16)]);
  assert.equal(await f.read(), undefined, 'do not exempt unknown variants or missing host provenance');
});

test('an exact typed RATE_LIMIT terminal is failed, not idle; earlier and unrelated 429s are not', async t=>{
  const f=await fixture(t);
  const limited={kind:'error',error:{code:'RATE_LIMIT',message:'one request at a time (429)'}};
  await f.write([start(),user(),{seq:12,type:'assistant/message',data:{turn:3,message:{role:'assistant',content:[
    {type:'reasoning',text:'work in progress'},{type:'tool-call',name:'run_code'}]}}},end(13,3,limited)]);
  assert.deepEqual(await f.read(),{state:'failed',reason:'rate_limited'});
  await f.write([start(),user(),user(12,'another live user prompt'),end(13,3,limited)]);
  assert.equal(await f.read(),undefined);
  await f.write([start(),user(),{seq:12,type:'tool/result',data:{turn:3,error:{code:'RATE_LIMIT'}}},end(13,3,{kind:'error'})]);
  assert.deepEqual(await f.read(),{state:'idle'});
  await f.write([start(),user(),reply(12,3,'如何处理 429'),end(13),start(14,4),user(15,'Later'),end(16,4,limited)]);
  assert.deepEqual(await f.read(),{state:'completed',text:'如何处理 429'});
});

test('a DSH repeat-tool host notice does not block an exact completed turn', async t => {
  const f = await fixture(t);
  const host = user(12, 'The host reports a repeated tool call', 'repeat-tool-reminder');
  host.data.source = { kind: 'repeat-tool-reminder', form: 'notice', summary: 'One repeat' };
  await f.write([start(), user(), host, reply(), end()]);
  assert.deepEqual(await f.read(), { state: 'completed', text: '已完成。' });
  await f.write([start(), user(), host, user(13, 'A human spoke next'), reply(14), end(15)]);
  assert.equal(await f.read(), undefined);
  await f.write([start(), user(), user(12, 'No notice metadata', 'repeat-tool-reminder'), reply(), end()]);
  assert.equal(await f.read(), undefined);
});

test('a report followed by a short note after a host job notice is returned whole', async t => {
  const f = await fixture(t);
  const jobs = user(14, 'Host: a background tool job has settled', 'tool-jobs');
  jobs.data.source = { kind: 'tool-jobs', form: 'notice', summary: 'Tool settlement summary' };
  const report = '# 审稿报告\n\n必须改三处。';
  const working = { seq: 12, type: 'assistant/message', data: { turn: 3, message: { role: 'assistant',
    content: [{ type: 'text', text: '我先读来源。' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] } } };
  await f.write([start(), user(), working, reply(13, 3, report), jobs, reply(15, 3, '后台任务不影响结论，报告以上一条为准。'), end(16)]);
  assert.deepEqual(await f.read(), { state: 'completed', text: report + '\n\n后台任务不影响结论，报告以上一条为准。' },
    'narration that carried a tool call stays out; both answers stay in');
});

test('only the matching terminal NO_ADAPTER retires the old model context',async t=>{
  const f=await fixture(t);
  await f.write([start(),user(),end(12,3,{kind:'error',error:{code:'NO_ADAPTER'}})]);
  assert.deepEqual(await f.read(),{state:'idle',adapterUnavailable:true});
});

test('a turn limit authorizes a successor only after an exact, zero-use first-step refusal',async t=>{
  const f=await fixture(t);
  const event=(type,step=1)=>({type,data:{turn:3,step}});
  const error={message:'sun API error (400): {"code":"session_turn_limit_exceeded","message":"100 turns"}'};
  const reason={kind:'error',error};
  const attempt=event('assistant/attempt');
  attempt.data.stream=[{chunk:{type:'usage',usage:{totalTokens:0}}},{chunk:{type:'finish',reason:{kind:'error'}}}];
  const first=event('step/start'),last=event('step/end');
  const read=async(events,terminal=reason)=>{
    await f.write([start(),...events.map((item,i)=>({...item,seq:11+i})),end(11+events.length,3,terminal)]);
    return f.read();
  };
  const exact=[first,user(),note(),attempt,last];
  assert.deepEqual(await read(exact),{state:'idle',turnLimit:'before_work'});
  assert.deepEqual(await read(exact,{kind:'error',error:{code:'session_turn_limit_exceeded'}}),
    {state:'idle',turnLimit:'before_work'});
  for(const events of [
    [first,user(),attempt,attempt,last], [first,user(),event('tool/start'),attempt,last],
    [first,user(),reply(),attempt,last], [first,attempt,user(),last],
    [first,user(),attempt,event('step/end',2)], [first,user(),attempt], [first,user(),event('unknown'),attempt,last],
    [first,user(),attempt,{type:'step/end',data:{turn:4,step:1}}],
  ]) assert.notEqual((await read(events))?.turnLimit,'before_work');
  assert.equal(await read([...exact,user(16,'another input')]),undefined);
  assert.equal(await read([first,user(11,'not our prompt'),attempt,last]),undefined);
  for(const terminal of [
    {kind:'error',error:{message:'100 turns: session_turn_limit_exceeded'}},
    {kind:'error',error:{message:'sun API error (400): not JSON'}},
    {kind:'error',error:{message:'sun API error (400): {"message":"session_turn_limit_exceeded"}'}},
    {kind:'cancelled',error}, {kind:'completed',error},
  ]) assert.equal((await read(exact,terminal))?.turnLimit,undefined);
  for(const usage of [{totalTokens:1},{totalTokens:0,outputTokens:1},{},undefined]) {
    attempt.data.stream[0].chunk.usage=usage;
    assert.equal((await read(exact))?.turnLimit,'uncertain');
  }
  attempt.data.stream[0].chunk.usage={totalTokens:0};
  attempt.data.stream[1].chunk.reason=reason;
  assert.equal((await read(exact))?.turnLimit,'before_work');
  for (const finish of [{kind:'completed'}, {kind:'error',error:{code:'RATE_LIMIT'}},
    {kind:'error',error:{message:'unrelated'}},{kind:'error',failure:{code:'NO_ADAPTER'}}]) {
    attempt.data.stream[1].chunk.reason=finish;
    assert.equal((await read(exact))?.turnLimit,'uncertain');
  }
});

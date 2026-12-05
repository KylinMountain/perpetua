import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generateSpeech, experimental_streamSpeech as streamSpeech } from 'ai';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { createMimoSpeech } from '../dist/core/mimo-speech.js';
import { Storage } from '../dist/core/storage.js';
import { spokenText, Voice } from '../dist/core/voice.js';

const pcm = [Buffer.from([1, 0, 2, 0]), Buffer.from([3, 0, 4, 0, 5, 0])];
const sse = pieces => pieces.map(piece => `data: ${JSON.stringify({ choices: [{ delta: { audio: { data: piece.toString('base64') } } }] })}\n\n`).join('') + 'data: [DONE]\n\n';

/** A MiMo stand-in that records requests and answers with the given body, split into awkward pieces. */
function fakeMimo(answer = () => ({ status: 200, body: sse(pcm) })) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const { status, body } = answer(calls.at(-1));
    const bytes = new TextEncoder().encode(body);
    const stream = new ReadableStream({ start(controller) { for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7)); controller.close(); } });
    return new Response(stream, { status, headers: { 'content-type': 'text/event-stream' } });
  };
  return { calls, fetch };
}

test('MiMo streams speech through AI SDK: words as the assistant, delivery as the user, PCM back', async () => {
  const mimo = fakeMimo();
  const model = createMimoSpeech({ apiKey: 'key-1', fetch: mimo.fetch })();
  const result = streamSpeech({ model, text: '你好，老板', voice: '冰糖', instructions: '平稳' });
  const chunks = [];
  for await (const chunk of result.audioStream) chunks.push(Buffer.from(chunk));
  assert.deepEqual(Buffer.concat(chunks), Buffer.concat(pcm));
  const [call] = mimo.calls;
  assert.equal(call.url, 'https://api.xiaomimimo.com/v1/chat/completions');
  assert.equal(call.headers.authorization, 'Bearer key-1');
  assert.deepEqual(call.body, { model: 'mimo-v2.5-tts', stream: true, audio: { format: 'pcm16', voice: '冰糖' },
    messages: [{ role: 'user', content: '平稳' }, { role: 'assistant', content: '你好，老板' }] });
});

test('a whole MiMo clip comes back through generateSpeech, and a refused key is an error', async () => {
  const wav = Buffer.from('RIFF....WAVE');
  const mimo = fakeMimo(call => call.body.stream ? { status: 401, body: '{"error":"bad key"}' }
    : { status: 200, body: JSON.stringify({ choices: [{ message: { audio: { data: wav.toString('base64') } } }] }) });
  const model = createMimoSpeech({ apiKey: 'key-1', fetch: mimo.fetch })();
  const { audio } = await generateSpeech({ model, text: '好', voice: 'Mia', outputFormat: 'wav' });
  assert.deepEqual(Buffer.from(audio.uint8Array), wav);
  assert.equal(mimo.calls[0].body.audio.format, 'wav');
  const failed = streamSpeech({ model, text: '好', onError: () => undefined });
  await assert.rejects(async () => { for await (const _ of failed.audioStream) { /* drain */ } }, /401/);
});

test('replies are read as speech, not as markdown', () => {
  assert.equal(spokenText('## 进展\n- **研发部**交回了 [PR](https://x.y/1)\n```js\ncode()\n```\n看 https://a.b/c 和 `npm test`'),
    '进展\n研发部交回了 PR\n（代码略）\n看 （链接） 和 npm test');
  assert.equal(spokenText('x'.repeat(5000)).length, 3000);
  assert.equal(spokenText('看 project_memory.md 和 WAIT_FOR_SLOT，a*b*c 不变，*强调* 和 _斜体_ 去掉'),
    '看 project_memory.md 和 WAIT_FOR_SLOT，a*b*c 不变，强调 和 斜体 去掉');
});

test('the MiMo key is kept privately; a new voice alone keeps it, and clearing turns speech off', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'perpetua-voice-'));
  try {
    const path = join(folder, 'voice.json');
    const voice = new Voice({ path, fetch: fakeMimo().fetch });
    assert.equal((await voice.status()).configured, false);
    assert.equal(await voice.speak('你好', new AbortController().signal), undefined);
    assert.equal(await voice.configure({ voice: '白桦' }), undefined);
    assert.equal((await voice.configure({ apiKey: ' key-1 ' })).voice, '冰糖');
    assert.equal((await voice.configure({ voice: '白桦' })).voice, '白桦');
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { apiKey: 'key-1', voice: '白桦' });
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal(JSON.stringify(await voice.status()).includes('key-1'), false);
    assert.equal((await new Voice({ path }).status()).voice, '白桦');
    assert.equal((await voice.clear()).configured, false);
    await assert.rejects(stat(path), { code: 'ENOENT' });
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test('the desktop gets a reply as streamed PCM, and plain errors when speech cannot start', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'perpetua-voice-'));
  const storage = await Storage.open(':memory:');
  let mode = 'ok';
  const mimo = fakeMimo(() => mode === 'ok' ? { status: 200, body: sse(pcm) } : mode === 'plain-error'
    ? { status: 200, body: '{"error":{"message":"quota"}}' } : { status: 401, body: 'bad key' });
  const voice = new Voice({ path: join(folder, 'voice.json'), fetch: mimo.fetch });
  const messages = { done: { id: 'done', state: 'answered', reply: '**好的**，已经安排。' }, waiting: { id: 'waiting', state: 'thinking', reply: null },
    rule: { id: 'rule', state: 'answered', reply: '---' } };
  const secretary = { messages: (_limit, id) => messages[id] ? [messages[id]] : [] };
  const server = controlServer(new Governance(storage), { ownerId: 'owner', token: 'voice-token', secretary, voice });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const get = path => fetch('http://127.0.0.1:' + server.address().port + path, { headers: { Authorization: 'Bearer voice-token' } });
  try {
    assert.equal((await get('/v1/secretary/messages/done/speech')).status, 409);
    await voice.configure({ apiKey: 'key-1' });
    const spoken = await get('/v1/secretary/messages/done/speech');
    assert.equal(spoken.status, 200);
    assert.match(spoken.headers.get('content-type'), /^audio\/pcm;rate=24000/);
    assert.deepEqual(Buffer.from(await spoken.arrayBuffer()), Buffer.concat(pcm));
    assert.equal(mimo.calls.at(-1).body.messages.at(-1).content, '好的，已经安排。');
    assert.equal((await get('/v1/secretary/messages/waiting/speech')).status, 404);
    mode = 'refused';
    const refused = await get('/v1/secretary/messages/done/speech');
    assert.equal(refused.status, 502);
    const reason = await refused.json();
    assert.match(reason.detail, /401/);
    assert.equal(reason.upstreamStatus, 401);
    // MiMo saying 200 with a plain error is a failure, not a silent success.
    mode = 'plain-error';
    const empty = await get('/v1/secretary/messages/done/speech');
    assert.equal(empty.status, 502);
    assert.match((await empty.json()).detail, /no audio/);
    // A reply that is only markup has nothing to say; that is neither an error nor a missing key.
    mode = 'ok';
    assert.equal((await get('/v1/secretary/messages/rule/speech')).status, 204);
    assert.equal((await (await get('/v1/voice')).json()).configured, true);
  } finally {
    server.close();
    storage.close();
    await rm(folder, { recursive: true, force: true });
  }
});

test('a MiMo that stops answering is given up on instead of holding the reading queue', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'perpetua-voice-'));
  try {
    let aborted = false;
    const fetch = async (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => { aborted = true; reject(init.signal.reason); });
    });
    const voice = new Voice({ path: join(folder, 'voice.json'), fetch, firstAudioMs: 50 });
    await voice.configure({ apiKey: 'key-1' });
    const audio = await voice.speak('你好', new AbortController().signal);
    const started = Date.now();
    await assert.rejects(async () => { for await (const _ of audio) { /* drain */ } }, /MiMo 没有回应/);
    assert.ok(Date.now() - started < 2_000);
    assert.equal(aborted, true);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test('when the desktop stops listening mid-reply, the MiMo request is dropped too', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'perpetua-voice-'));
  const storage = await Storage.open(':memory:');
  let upstreamAborted = false;
  const piece = new TextEncoder().encode(sse([Buffer.alloc(64 * 1024, 1)]).replace('data: [DONE]\n\n', ''));
  const fetch = async (_url, init) => {
    init.signal.addEventListener('abort', () => { upstreamAborted = true; });
    // Endless audio: only the listener leaving can end it.
    return new Response(new ReadableStream({ pull(controller) { if (init.signal.aborted) controller.error(init.signal.reason); else controller.enqueue(piece); } }), { status: 200 });
  };
  const voice = new Voice({ path: join(folder, 'voice.json'), fetch });
  await voice.configure({ apiKey: 'key-1' });
  const secretary = { messages: () => [{ id: 'long', state: 'answered', reply: '很长的一段' }] };
  const server = controlServer(new Governance(storage), { ownerId: 'owner', token: 'voice-token', secretary, voice });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const listening = new AbortController();
    const response = await globalThis.fetch('http://127.0.0.1:' + server.address().port + '/v1/secretary/messages/long/speech',
      { headers: { Authorization: 'Bearer voice-token' }, signal: listening.signal });
    assert.equal(response.status, 200);
    await response.body.getReader().read();
    listening.abort();
    for (let i = 0; i < 200 && !upstreamAborted; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(upstreamAborted, true);
  } finally {
    server.closeAllConnections?.();
    server.close();
    storage.close();
    await rm(folder, { recursive: true, force: true });
  }
});

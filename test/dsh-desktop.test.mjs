import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, zstdCompressSync } from 'node:zlib';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { connectDshDesktop, DshImageInputRejected, DshRateLimited } from '../dist/core/dsh-desktop.js';

const SECRET = randomBytes(32);

// Mint a .dsh home whose browser-session secret is SECRET, so the module forges a cookie we can verify.
async function fakeHome() {
  const home = await mkdtemp(join(tmpdir(), 'dsh-home-'));
  await writeFile(join(home, '.credentials.yaml'),
    `records:\n  client-connection/browser-session:\n    kind: grant\n    payload:\n      version: 1\n      secret: ${SECRET.toString('base64url')}\n`);
  return home;
}

// A stand-in for the desktop /api: it verifies the forged cookie, then answers the session RPCs.
const rawDshReply = Symbol('raw DSH response');
const turnEnd = (kind = 'completed') => ({ event: { type: 'turn/end', data: { reason: { kind } } } });
const messageFrame = (role, text) => ({ event: { data: { message: { role, content: [{ type: 'text', text }] } } } });

// Use numbered, contiguous, newest-first session event records for positive RPC evidence.
function fixtureWaitRecords(records,afterSeq) {
  if (!records?.length || records.some(record=>record.seq!==undefined||record.event?.seq!==undefined)) return records;
  let seq=afterSeq, turn=0, open=false;
  const ascending=[];
  const append=(type,data)=>{const index=++seq;ascending.push({seq:index,event:{seq:index,type,data}});};
  for (const {event} of [...records].reverse()) {
    const role=event.data?.message?.role;
    const type=event.type??event.kind??(role==='user'?'user/message':role==='assistant'?'assistant/message':'fixture/other');
    if (type==='user/message' && !open) {open=true;append('turn/start',{turn:++turn});}
    append(type,type==='user/message'?event.data:{...event.data,turn});
    if (type==='turn/end') open=false;
  }
  return ascending.reverse();
}

function fakeDsh(handlers, { echoPrompt = true, proveFrames = true } = {}) {
  let lastPrompt;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const endpoint = req.url.slice('/api/'.length);
      const authority = `127.0.0.1:${server.address().port}`;
      const name = `dsh-auth-${createHash('sha256').update(authority).digest('base64url')}`;
      const cookie = (req.headers.cookie ?? '').split(';').map(s => s.trim()).find(s => s.startsWith(`${name}=`));
      const value = cookie?.slice(name.length + 1) ?? '';
      const [version, payload, signature] = value.split('.');
      const ok = version === 'v1' && signature === createHmac('sha256', SECRET).update(payload).digest('base64url');
      const rpcId = JSON.parse(body).rpcId;
      if (!ok) { res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: false, error: { message: 'unauthenticated' } } })); return; }
      let value2;
      try {
        const args = JSON.parse(body).payload.args;
        value2 = handlers[endpoint]?.(args);
        if (endpoint === 'session/prompt') lastPrompt = args.request?.content?.[0]?.text;
        if (value2?.[rawDshReply]) {
          const { status, body } = value2[rawDshReply](rpcId);
          if (status==='hang') return;
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(body);
          return;
        }
        // Most tests specify only assistant output. The RPC also journals the submitted user turn.
        if (echoPrompt && endpoint === 'session/wait' && typeof lastPrompt === 'string' && value2?.reason === 'idle'
          && value2.output?.records?.length && !value2.output.records.some(row => row.event?.data?.message?.role === 'user'))
        {
          if (!value2.output.records.some(row => (row.event?.type ?? row.event?.kind) === 'turn/end'))
            value2.output.records.unshift(turnEnd());
          value2.output.records.push(messageFrame('user', lastPrompt));
        }
        if (proveFrames && endpoint==='session/wait' && value2?.output?.records)
          value2.output.records=fixtureWaitRecords(value2.output.records,args.request?.afterSeq??0);
      }
      catch (error) { res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: false, error: { message: error.message } } })); return; }
      res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value: value2 ?? {} } }));
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('desktop API: prompt queues and returns the assistant final text', async () => {
  const home = await fakeHome();
  const prompts = [];
  const server = await fakeDsh({
    'session/modelCatalog': () => ({ models: [] }),
    'session/state': () => ({ cursor: 10, active: false, running: false, queue: [], pendingInput: [] }),
    'session/prompt': ({ request }) => { prompts.push(request); return { accepted: true }; },
    'session/wait': () => ({ reason: 'idle', output: { records: [
      { event: { data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'think' }, { type: 'text', text: '收到。' }] } } } },
    ] } }),
  });
  const desktop = await connectDshDesktop({ home, totalMs: 5000, discover: async () => [server.address().port] });
  assert.ok(desktop, 'app should be reachable');
  const result = await desktop.prompt('session-x', '你好', undefined);
  assert.deepEqual(result, { text: '收到。', sessionId: 'session-x' });
  assert.equal(prompts[0].mode, 'queue');
  assert.match(prompts[0].content[0].text, /^你好\n\n\[Perpetua 本轮回执标识：/);
  server.close();
});

test('desktop API: activity belongs to the exact prompt, not registration or a later user turn', async t => {
  let submitted, waits = 0, reported = 0, accepted = 0;
  const server = await fakeDsh({
    'session/modelCatalog': () => ({}),
    'session/state': () => ({ cursor: 10, running: false, queue: [] }),
    'session/prompt': ({ request }) => { submitted = request.content[0].text; return { accepted: true }; },
    'session/wait': () => {
      waits++;
      if (waits === 1) {
        assert.equal(reported, 0, 'a queue acknowledgment is not native activity');
        assert.equal(accepted, 1, 'the queue acknowledges its own checkpoint separately');
        return { reason: 'timeout', output: { records: [messageFrame('user', submitted)] } };
      }
      if (waits === 2) return { reason: 'timeout', output: { records: [
        messageFrame('assistant', 'another turn'), messageFrame('user', 'later request'), messageFrame('user', submitted),
      ] } };
      if (waits === 3) {
        assert.equal(reported, 0, 'another user turn cannot prove this prompt started');
        return { reason: 'timeout', output: { records: [messageFrame('assistant', 'in progress'), messageFrame('user', submitted)] } };
      }
      assert.equal(reported, 1, 'an observed response proves native activity before completion');
      return { reason: 'idle', output: { records: [turnEnd(), messageFrame('assistant', 'done'), messageFrame('user', submitted)] } };
    },
  }, { echoPrompt: false });
  t.after(() => server.close());
  const desktop = await connectDshDesktop({ home: await fakeHome(), discover: async () => [server.address().port] });
  assert.deepEqual(await desktop.prompt('s', 'one queued request', undefined, [], undefined,
    { accepted: () => { accepted++; }, activity: () => { reported++; } }),
    { text: 'done', sessionId: 's' });
  assert.equal(reported, 1);
});

test('desktop API: successful RPC without positive queue admission does not emit an acceptance', async t => {
  let submitted, accepted = 0, started = 0;
  const server = await fakeDsh({
    'session/modelCatalog': () => ({}),
    'session/state': () => ({ cursor: 10, running: false, queue: [] }),
    'session/prompt': ({ request }) => { submitted = request.content[0].text; return { accepted: false }; },
    'session/wait': () => ({ reason: 'idle', output: { records: [messageFrame('user', submitted)] } }),
  }, { echoPrompt: false });
  t.after(() => server.close());
  const desktop = await connectDshDesktop({ home: await fakeHome(), discover: async () => [server.address().port] });
  assert.equal(await desktop.prompt('s', 'one queued request', undefined, [], undefined,
    { accepted: () => { accepted++; }, activity: () => { started++; } }), undefined);
  assert.deepEqual([accepted, started], [0, 0]);
});

test('desktop API: recovery reads only the reply for a saved turn after its cursor', async t => {
  const home = await fakeHome();
  const frame = (role, text) => ({ event: { data: { message: { role, content: [{ type: 'text', text }] } } } });
  let saved, submitted, omitOriginal = false;
  const server = await fakeDsh({
    'session/modelCatalog': () => ({ models: [] }),
    'session/state': () => ({ cursor: 13, running: false, queue: [] }),
    'session/prompt': ({ request }) => {
      assert.equal(saved.afterSeq, 13, 'the checkpoint is durable before submission');
      submitted = request.content[0].text;
      return { accepted: true };
    },
    'session/wait': ({ request }) => {
      assert.equal(request.afterSeq, 13);
      return { reason: 'idle', output: { records: [
        frame('assistant', '人后来发的另一轮回复'), frame('user', '后来的另一轮'),
        ...(omitOriginal ? [] : [turnEnd(), frame('assistant', '工单这一轮的回复'), frame('user', submitted)]),
      ] } };
    },
  });
  t.after(() => server.close());
  const desktop = await connectDshDesktop({ home, discover: async () => [server.address().port] });
  assert.deepEqual(await desktop.prompt('session-x', '工单要求', undefined, [], checkpoint => { saved = checkpoint; }),
    { text: '工单这一轮的回复', sessionId: 'session-x' });
  assert.deepEqual(await desktop.observeTurn('session-x', saved), { state: 'completed', text: '工单这一轮的回复' });
  omitOriginal = true;
  assert.equal(await desktop.observeTurn('session-x', saved), undefined);
});

test('desktop API: pictures go into the prompt as DSH image parts', async () => {
  const home = await fakeHome();
  const prompts = [];
  const server = await fakeDsh({
    'session/modelCatalog': () => ({ models: [] }),
    'session/state': () => ({ cursor: 1 }),
    'session/prompt': ({ request }) => { prompts.push(request); return { accepted: true }; },
    'session/wait': () => ({ reason: 'idle', output: { records: [
      { event: { data: { message: { role: 'assistant', content: [{ type: 'text', text: '看到截图了。' }] } } } },
    ] } }),
  });
  const desktop = await connectDshDesktop({ home, totalMs: 5000, discover: async () => [server.address().port] });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  await desktop.prompt('session-x', '看这张', undefined, [{ mime: 'image/png', data: png }]);
  assert.match(prompts[0].content[0].text, /^看这张\n\n\[Perpetua 本轮回执标识：/);
  assert.deepEqual(prompts[0].content.slice(1), [{ type: 'image', mediaType: 'image/png', data: png.toString('base64') }]);
  server.close();
});

test('desktop API: a prompt DSH refuses ends the turn instead of leaving it unknown', async () => {
  const home = await fakeHome();
  const server = await fakeDsh({
    'session/modelCatalog': () => ({ models: [] }),
    'session/state': () => ({ cursor: 1 }),
    'session/prompt': () => { throw new Error('Model "group/deepseekv41flash" does not support image input.'); },
  });
  const desktop = await connectDshDesktop({ home, totalMs: 5000, discover: async () => [server.address().port] });
  const { processExited } = await import('../dist/core/agent-session-runner.js');
  const error = await desktop.prompt('session-x', '看这张', undefined, [{ mime: 'image/png', data: Buffer.from([1]) }]).then(() => undefined, value => value);
  assert.match(error.message, /does not support image input/);
  assert.equal(processExited(error), true);
  server.close();
});

const ambiguousSubmitResponses = [
  ['a 5xx response after transport reached the submit handler', rpcId => ({
    status: 503, body: JSON.stringify({type:'server-response',rpcId,
      result:{ok:false,error:{message:'image_unscreenable'}}}),
  })],
  ['a malformed JSON response', () => ({status:200,body:'{truncated'})],
  ['a missing result envelope', rpcId => ({
    status: 200, body: JSON.stringify({type:'server-response',rpcId}),
  })],
  ['a response taking a different RPC identity', () => ({
    status: 200, body: JSON.stringify({type:'server-response',rpcId:'another-rpc',
      result:{ok:false,error:{message:'image_unscreenable'}}}),
  })],
  ['free-form error with the word image_unscreenable but no typed refusal', rpcId => ({
    status: 200, body: JSON.stringify({type:'server-response',rpcId,
      result:{ok:false,error:{message:'An earlier image_unscreenable event obstructed response formatting'}}}),
  })],
  ['an untyped exception after submission', rpcId => ({
    status: 200, body: JSON.stringify({type:'server-response',rpcId,
      result:{ok:false,error:{message:'Failed to persist response'}}}),
  })],
];
for (const [name, raw] of ambiguousSubmitResponses) test('desktop API: ' + name + ' keeps the exact submission unknown', async t => {
  let calls = 0, cancels = 0, waitCalls = 0, saved;
  const server = await fakeDsh({
    'session/modelCatalog': () => ({}),
    'session/state': () => ({cursor:4}),
    'session/prompt': () => { calls++; return {[rawDshReply]:raw}; },
    'session/wait': () => { waitCalls++; return {reason:'idle',output:{records:[]}}; },
    'session/cancel': () => { cancels++; },
  });
  t.after(() => server.close());
  const desktop = await connectDshDesktop({home:await fakeHome(),discover:async()=>[server.address().port]});
  await assert.rejects(desktop.prompt('session-x','do not guess whether this ran',undefined,[],value=>{saved=value;}),
    error => error.processExited!==true && !(error instanceof DshImageInputRejected));
  assert.equal(calls,1);
  assert.equal(cancels,0);
  assert.equal(waitCalls,0);
  assert.equal(saved.afterSeq,4);
  assert.match(saved.promptDigest,/^[a-f0-9]{64}$/);
});

test('desktop API: a typed rejection on the same prompt RPC is terminal', async t => {
  let prompts=0;
  const server=await fakeDsh({
    'session/modelCatalog': () => ({}),
    'session/state': () => ({cursor:3}),
    'session/prompt': () => {
      prompts++;
      return {[rawDshReply]:rpcId=>({status:200,body:JSON.stringify({type:'server-response',rpcId,
        result:{ok:false,error:{code:'IMAGE_UNSCREENABLE',message:'validation refused the prompt'}}})})};
    },
  });
  t.after(()=>server.close());
  const desktop=await connectDshDesktop({home:await fakeHome(),discover:async()=>[server.address().port]});
  await assert.rejects(desktop.prompt('fixture','send once'),error=>error instanceof DshImageInputRejected && error.processExited===true);
  assert.equal(prompts,1);
});

test('desktop API: running reports a session with a turn in progress or queued', async () => {
  const home = await fakeHome();
  // A loaded but idle session is `active` with nothing running or queued, as the app reports a session it has open.
  const states = { idle: { running: false, active: true, queue: [] }, busy: { running: true }, queued: { running: false, queue: [{}] },
    unloaded: { running: false, active: false, queue: null } };
  const server = await fakeDsh({
    'session/modelCatalog': () => ({ models: [] }),
    'session/state': ({ request }) => states[request.sessionId],
  });
  const desktop = await connectDshDesktop({ home, discover: async () => [server.address().port] });
  assert.deepEqual([await desktop.running('idle'), await desktop.running('busy'), await desktop.running('queued'), await desktop.running('unloaded')],
    [false, true, true, false]);
  server.close();
});

test('desktop API: create joins a workspace and returns the new session id', async () => {
  const home = await fakeHome();
  let created;
  const server = await fakeDsh({
    'session/modelCatalog': () => ({ models: [] }),
    'session/create': ({ request }) => { created = request; return { sessionId: 'session-new' }; },
  });
  const desktop = await connectDshDesktop({ home, discover: async () => [server.address().port] });
  const sid = await desktop.create({ workspaceId: 'ws-1' });
  assert.equal(sid, 'session-new');
  assert.equal(created.workspaceId, 'ws-1');
  server.close();
});

test('desktop API: workspaceFor resolves a workspace id by directory path', async () => {
  const home = await fakeHome();
  let path;
  const server = await fakeDsh({
    'session/modelCatalog': () => ({}),
    'workspace/create': ({ request }) => { path = request.path; return { workspace: { workspaceId: 'ws-9' }, created: false }; },
  });
  const desktop = await connectDshDesktop({ home, discover: async () => [server.address().port] });
  assert.equal(await desktop.workspaceFor('/x/secretary'), 'ws-9');
  assert.equal(path, '/x/secretary');
  server.close();
});

test('desktop API: no secret means no desktop client, so the caller falls back to headless', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-empty-'));
  const desktop = await connectDshDesktop({ home, discover: async () => [1] });
  assert.equal(desktop, undefined);
});

test('desktop API: a port that rejects the cookie is skipped', async () => {
  const home = await fakeHome();
  // modelCatalog is the auth probe; a server that always 401s should leave no usable port.
  const server = await new Promise(resolve => {
    const s = createServer((req, res) => {
      let b = ''; req.on('data', c => { b += c; });
      req.on('end', () => res.end(JSON.stringify({ type: 'server-response', rpcId: JSON.parse(b).rpcId, result: { ok: false, error: { message: 'nope' } } })));
    });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const desktop = await connectDshDesktop({ home, discover: async () => [server.address().port] });
  assert.equal(desktop, undefined);
  server.close();
});

test('desktop API: even completed reasoning-only output never submits another prompt', async t => {
  let prompts=0;
  const thinking='I should read the reports.';
  const echo={event:{data:{message:{role:'assistant',content:[{type:'reasoning',text:thinking},{type:'text',text:thinking}]}}}};
  const server=await fakeDsh({
    'session/modelCatalog':()=>({}),
    'session/state':()=>({cursor:3}),
    'session/prompt':()=>{prompts++;return {accepted:true};},
    'session/wait':()=>({reason:'idle',output:{records:[turnEnd(),echo]}}),
  });
  t.after(()=>server.close());
  const desktop=await connectDshDesktop({home:await fakeHome(),discover:async()=>[server.address().port]});
  assert.deepEqual(await desktop.prompt('fixture','brief'),{noReply:true,sessionId:'fixture'});
  assert.equal(prompts,1);
});

for (const kind of ['cancelled','error']) test('desktop API: '+kind+' with an unfinished tool request never resubmits',async t=>{
  let prompts=0,submitted;
  const tool={event:{data:{message:{role:'assistant',content:[{type:'tool-call',name:'run_code'}]}}}};
  const server=await fakeDsh({
    'session/modelCatalog':()=>({}),
    'session/state':()=>({cursor:prompts*10}),
    'session/prompt':({request})=>{prompts++;submitted=request.content[0].text;return {accepted:true};},
    'session/wait':()=>({reason:'idle',output:{records:[turnEnd(kind),tool,messageFrame('user',submitted)]}}),
  },{echoPrompt:false});
  t.after(()=>server.close());
  const desktop=await connectDshDesktop({home:await fakeHome(),discover:async()=>[server.address().port]});
  let checkpoint;
  assert.deepEqual(await desktop.prompt('fixture','work with tools',undefined,[],value=>{checkpoint=value;}),
    {noReply:true,sessionId:'fixture'});
  assert.deepEqual(await desktop.observeTurn('fixture',checkpoint),{state:'idle'});
  assert.equal(prompts,1);
});

test('desktop API: a terminal image rejection is not continued in the same context', async t => {
  const home = await fakeHome();
  const prompts = [];
  const cut = { event: { data: { message: { role: 'assistant', content: [{ type: 'tool-call', name: 'run_code' }] } } } };
  const message = 'FreePi: send images inline (HTTP 400, image_unscreenable, request id fixture)';
  const failure = { event: { type: 'turn/end', data: { reason: { error: { message } } } } };
  const server = await fakeDsh({
    'session/modelCatalog': () => ({}),
    'session/state': () => ({ cursor: 4, running: false, queue: [] }),
    'session/prompt': ({ request }) => { prompts.push(request.content[0].text); return { accepted: true }; },
    'session/wait': () => ({ reason: 'idle', output: { records: [
      failure, cut, { event: { data: { message: { role: 'user', content: [{ type: 'text', text: prompts[0] }] } } } },
    ] } }),
  });
  t.after(() => server.close());
  const desktop = await connectDshDesktop({ home, discover: async () => [server.address().port] });
  let checkpoint;
  await assert.rejects(desktop.prompt('session-image-rejection', '继续写稿', undefined, [], value => { checkpoint = value; }), error => {
    assert.ok(error instanceof DshImageInputRejected);
    assert.equal(error.code, 'image_unscreenable');
    assert.equal(error.processExited, true);
    assert.doesNotMatch(error.message, /request id fixture/);
    return true;
  });
  assert.equal(prompts.length, 1, 'a text-only retry would still carry the rejected image from history');
  assert.deepEqual(await desktop.observeTurn('session-image-rejection', checkpoint), { state: 'failed', reason: 'image_unscreenable' });
  assert.equal(await desktop.observeTurn('session-image-rejection', { ...checkpoint, promptDigest: 'another turn' }), undefined,
    'do not attribute a rejection to an unrelated recovery checkpoint');
});

test('desktop API: recognizes image failures from the latest attempt when the turn end has no details', async t => {
  const home = await fakeHome();
  let prompts = 0, withFailure = true;
  const attempt = { event: { kind: 'assistant/attempt', data: { stream: [
    { chunk: { reason: { failure: { code: 'image_unscreenable' } } } },
  ] } } };
  const answer = { event: { data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Related error: image_unscreenable.' }] } } } };
  const server = await fakeDsh({
    'session/modelCatalog': () => ({}),
    'session/state': () => ({ cursor: 4, running: false, queue: [] }),
    'session/prompt': () => { prompts++; return { accepted: true }; },
    'session/wait': () => ({ reason: 'idle', output: { records: withFailure ? [turnEnd('failed'), attempt, answer] : [
      { event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } }, answer, attempt,
    ] } }),
  });
  t.after(() => server.close());
  const desktop = await connectDshDesktop({ home, discover: async () => [server.address().port] });
  await assert.rejects(desktop.prompt('session-x', '写稿', undefined), DshImageInputRejected);
  withFailure = false;
  assert.deepEqual(await desktop.prompt('session-x', '解释报错', undefined),
    { text: 'Related error: image_unscreenable.', sessionId: 'session-x' }, 'do not interpret a successful explanation or an older attempt as a current failure');
  assert.equal(prompts, 2);
});

test('desktop API: a turn that ends without a usable reply is reported as finished, not unknown', async () => {
  const home = await fakeHome();
  let prompts = 0;
  const thinking = 'I should check the reports first.';
  const server = await fakeDsh({
    'session/modelCatalog': () => ({}),
    'session/state': () => ({ cursor: prompts * 10 }),
    'session/prompt': () => { prompts++; return { accepted: true }; },
    'session/wait': () => ({ reason: 'idle', output: { records: [
      { event: { data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: thinking }, { type: 'text', text: thinking }] } } } }] } }),
  });
  const desktop = await connectDshDesktop({ home, totalMs: 5000, discover: async () => [server.address().port] });
  assert.deepEqual(await desktop.prompt('session-x', '早报', undefined), { noReply: true, sessionId: 'session-x' });
  assert.equal(prompts, 1, 'the exact end never authorizes another prompt');
  server.close();
});

test('desktop API: cancellation with unfinished assistant text proves stop, not delivery', async t => {
  let submitted,checkpoint;
  const server=await fakeDsh({
    'session/modelCatalog':()=>({}),
    'session/state':()=>({cursor:3,running:false}),
    'session/prompt':({request})=>{submitted=request.content[0].text;return {accepted:true};},
    'session/wait':()=>({reason:'idle',output:{records:[
      turnEnd('cancelled'),messageFrame('assistant','unfinished output from the old turn'),messageFrame('user',submitted),
    ]}}),
  },{echoPrompt:false});
  t.after(()=>server.close());
  const desktop=await connectDshDesktop({home:await fakeHome(),discover:async()=>[server.address().port]});
  assert.deepEqual(await desktop.prompt('fixture','attempt with a cancelled output',undefined,[],value=>{checkpoint=value;}),
    {noReply:true,sessionId:'fixture'});
  assert.deepEqual(await desktop.observeTurn('fixture',checkpoint),{state:'idle'});
});

test('desktop API: a deadline without exact stop authority keeps the submission unknown', async t => {
  let cancelled=0, submitted=0;
  const server = await fakeDsh({
    'session/modelCatalog': () => ({}),
    'session/state': () => ({cursor:3,running:true}),
    'session/prompt': () => {submitted++;return {accepted:true};},
    'session/wait': () => ({reason:'timeout',output:{records:[]}}),
    'session/cancel': () => {cancelled++;},
  });
  t.after(() => server.close());
  const desktop = await connectDshDesktop({home:await fakeHome(),totalMs:100,discover:async()=>[server.address().port]});
  assert.equal(await desktop.prompt('session-x','still running'),undefined);
  assert.equal(submitted,1);
  assert.equal(cancelled,0);
});

test('desktop API: an exact earlier terminal is adopted without cancelling or reading a later human turn as ours', async t => {
  let cancelled=0, submitted, checkpoint;
  const server = await fakeDsh({
    'session/modelCatalog': () => ({}),
    'session/state': () => ({cursor:3,running:true}),
    'session/prompt': ({request}) => {submitted=request.content[0].text;return {accepted:true};},
    'session/wait': () => ({reason:'timeout',output:{records:[
      messageFrame('assistant','later human progress'),messageFrame('user','another person’s next task'),
      turnEnd(),messageFrame('assistant','exact earlier answer'),messageFrame('user',submitted),
    ]}}),
    'session/cancel': () => {cancelled++;},
  },{echoPrompt:false});
  t.after(() => server.close());
  const desktop = await connectDshDesktop({home:await fakeHome(),totalMs:500,discover:async()=>[server.address().port]});
  assert.deepEqual(await desktop.prompt('session-x','my earlier task',undefined,[],value=>{checkpoint=value;}),
    {text:'exact earlier answer',sessionId:'session-x'});
  assert.deepEqual(await desktop.observeTurn('session-x',checkpoint),{state:'completed',text:'exact earlier answer'});
  assert.equal(cancelled,0);
});

test('desktop API: a non-responding polling RPC cannot pin the caller past its deadline', {timeout:3000}, async t => {
  let prompts=0,waits=0,cancels=0;
  const server=await fakeDsh({
    'session/modelCatalog':()=>({}),
    'session/state':()=>({cursor:4}),
    'session/prompt':()=>{prompts++;return {accepted:true};},
    'session/wait':()=>{waits++;return {[rawDshReply]:()=>({status:'hang'})};},
    'session/cancel':()=>{cancels++;},
  });
  t.after(()=>{server.closeAllConnections();server.close();});
  const desktop=await connectDshDesktop({home:await fakeHome(),totalMs:500,discover:async()=>[server.address().port]});
  assert.equal(await desktop.prompt('fixture','waiting for the model'),undefined);
  assert.deepEqual([prompts,waits,cancels],[1,1,0]);
});

test('desktop API: rename titles a workspace or a session', async () => {
  const home = await fakeHome();
  const calls = [];
  const server = await fakeDsh({
    'session/modelCatalog': () => ({}),
    'workspace/rename': ({ request }) => { calls.push(['workspace', request]); return {}; },
    'session/rename': ({ request }) => { calls.push(['session', request]); return {}; },
  });
  const desktop = await connectDshDesktop({ home, discover: async () => [server.address().port] });
  await desktop.rename({ workspaceId: 'ws-lab' }, '实验室');
  await desktop.rename({ sessionId: 's-1' }, '研究：本机部署');
  assert.deepEqual(calls, [['workspace', { workspaceId: 'ws-lab', title: '实验室' }], ['session', { sessionId: 's-1', title: '研究：本机部署' }]]);
  server.close();
});

test('desktop API: asks Forge to create the worktree and only reports its effective checkout', async () => {
  const home=await fakeHome();
  const worktree={path:'/repo/.agents/worktrees/dsh-01',branch:'dsh-01',baseCommit:'a'.repeat(40),repositoryRoot:'/repo'};
  let cwd='/repo', requestArgs;
  const server=await fakeDsh({
    'session/modelCatalog':()=>({models:[]}),
    'forgePanel/requestWorktree':args=>{requestArgs=args;},
    'session/projections':()=>({kind:'sequenced',values:{forgeWorktree:worktree,workingDirectory:cwd}}),
  });
  try {
    const desktop=await connectDshDesktop({home,discover:async()=>[server.address().port]});
    await desktop.requestWorktree('session-ticket',worktree.baseCommit);
    assert.deepEqual(requestArgs,{sessionId:'session-ticket',from:worktree.baseCommit});
    assert.equal(await desktop.worktree('session-ticket'),undefined);
    cwd=worktree.path;
    assert.deepEqual(await desktop.worktree('session-ticket'),worktree);
  } finally {server.close();}
});

test('desktop API: earlier rejected submission wins over a queued duplicate text and later success', async t => {
  let submitted, sends = 0;
  const home = await fakeHome();
  const server = await fakeDsh({
    'session/modelCatalog': () => ({}),
    'session/state': () => ({ cursor: 10, running: false }),
    'session/prompt': ({ request }) => { sends++; submitted = request.content[0].text; return { accepted: true }; },
    'session/wait': () => ({ reason: 'idle', output: { records: [
      { event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } },
      messageFrame('assistant', 'a later unrelated reply'),
      messageFrame('user', 'the same instructions'),
      { event: { type: 'turn/end', data: { reason: { kind: 'failed' } } } },
      { event: { type: 'assistant/attempt', data: { stream: [{ chunk: { reason: { failure: { code: 'image_unscreenable' } } } }] } } },
      messageFrame('user', submitted),
    ] } }),
  });
  t.after(() => server.close());
  const desktop = await connectDshDesktop({ home, discover: async () => [server.address().port] });
  await assert.rejects(desktop.prompt('s', 'the same instructions'), DshImageInputRejected);
  assert.equal(sends, 1);
});

test('desktop API: a cursor gap and later native turn cannot settle the submitted turn', async t => {
  let submitted, checkpoint;
  const event=(seq,type,data)=>({seq,event:{seq,type,data}});
  const server=await fakeDsh({
    'session/modelCatalog':()=>({}),
    'session/state':()=>({cursor:10,running:false}),
    'session/prompt':({request})=>{submitted=request.content[0].text;return {accepted:true};},
    'session/wait':()=>({reason:'idle',output:{records:[
      event(16,'turn/end',{turn:2,reason:{kind:'completed'}}),
      event(15,'assistant/message',{turn:2,message:{role:'assistant',content:[{type:'text',text:'foreign assistant reply'}]}}),
      event(13,'turn/start',{turn:2}),
      event(12,'user/message',{turn:1,message:{role:'user',content:[{type:'text',text:submitted}]}}),
      event(11,'turn/start',{turn:1}),
    ]}}),
  },{echoPrompt:false});
  t.after(()=>server.close());
  const desktop=await connectDshDesktop({home:await fakeHome(),discover:async()=>[server.address().port]});
  assert.equal(await desktop.prompt('fixture','my request',undefined,[],value=>{checkpoint=value;}),undefined);
  assert.equal(await desktop.observeTurn('fixture',checkpoint),undefined);
});

test('desktop API: a legacy adjacency-only projection needs exact journal evidence to report delivery', async t => {
  const id='session-9a876543-1234-1234-abcd-1234567890ab',home=await fakeHome();
  const directory=join(home,'sessions','compat',id);
  await mkdir(directory,{recursive:true});
  const log=join(directory,'session.v4.jsonl.zstd');
  let submitted,checkpoint,awaited;
  const server=await fakeDsh({
    'session/modelCatalog':()=>({}),
    'session/state':()=>({cursor:10,running:false}),
    'session/prompt':({request})=>{submitted=request.content[0].text;return {accepted:true};},
    'session/wait':()=>({reason:'idle',output:{records:[turnEnd(),messageFrame('assistant','unproved RPC text'),messageFrame('user',submitted)]}}),
  },{echoPrompt:false,proveFrames:false});
  t.after(async()=>{server.close();await rm(home,{recursive:true,force:true});});
  const desktop=await connectDshDesktop({home,discover:async()=>[server.address().port]});
  awaited=await desktop.prompt(id,'a legacy request',undefined,[],value=>{checkpoint=value;});
  assert.equal(awaited,undefined);
  const frames=[
    {type:'session',id,version:4},
    {seq:11,type:'turn/start',data:{turn:4}},
    {seq:12,type:'user/message',data:{role:'user',source:{kind:'user'},content:[{type:'text',text:submitted}]}},
    {seq:13,type:'assistant/message',data:{turn:4,message:{role:'assistant',content:[{type:'text',text:'proved V4 output'}]}}},
    {seq:14,type:'turn/end',data:{turn:4,reason:{kind:'completed'}}},
  ];
  await writeFile(log,Buffer.concat(frames.map(frame=>zstdCompressSync(Buffer.from(JSON.stringify(frame)+'\n')))));
  assert.deepEqual(await desktop.observeTurn(id,checkpoint),{state:'completed',text:'proved V4 output'});
});

test('desktop API: an idle result without this submission remains unconfirmed', async t => {
  let sends = 0;
  const home = await fakeHome();
  const server = await fakeDsh({
    'session/modelCatalog': () => ({}),
    'session/state': () => ({ cursor: 10, running: false }),
    'session/prompt': () => { sends++; return { accepted: true }; },
    'session/wait': () => ({ reason: 'idle', output: { records: [messageFrame('assistant', 'unrelated reply')] } }),
  }, { echoPrompt: false });
  t.after(() => server.close());
  const desktop = await connectDshDesktop({ home, discover: async () => [server.address().port] });
  assert.equal(await desktop.prompt('s', 'queued request'), undefined);
  assert.equal(sends, 1);
});

test('desktop API: its user frame and incomplete output cannot establish an end in an idle session', async t => {
  let submitted, checkpoint, frames = [];
  const server = await fakeDsh({
    'session/modelCatalog': () => ({}),
    'session/state': () => ({ cursor: 10, running: false, queue: [] }),
    'session/prompt': ({ request }) => { submitted = request.content[0].text; return { accepted: true }; },
    'session/wait': () => ({ reason: 'idle', output: { records: [...frames, messageFrame('user', submitted)] } }),
  }, { echoPrompt: false });
  t.after(() => server.close());
  const desktop = await connectDshDesktop({ home: await fakeHome(), discover: async () => [server.address().port] });
  const send = () => desktop.prompt('s', 'queued request', undefined, [], saved => { checkpoint = saved; });
  assert.equal(await send(), undefined, 'live result with only admission is unknown');
  assert.equal(await desktop.observeTurn('s', checkpoint), undefined, 'recovery with only admission is unknown');
  frames = [turnEnd(), messageFrame('assistant', 'unrelated reply'), messageFrame('user', 'human request'), messageFrame('assistant', 'partial own answer')];
  assert.equal(await send(), undefined, 'partial output and the next request end do not complete this request');
  assert.equal(await desktop.observeTurn('s', checkpoint), undefined);
  assert.deepEqual(await desktop.observeTurn('s'), { state: 'idle' }, 'uncheckpointed callers keep global idle semantics');
  frames = [turnEnd()];
  assert.deepEqual(await send(), { noReply: true, sessionId: 's' });
  assert.deepEqual(await desktop.observeTurn('s', checkpoint), { state: 'idle' }, 'the exact terminal frame is enough without output');
});

test('desktop API: a newer user turn and global state are not authority to cancel or settle an older submission', async t => {
  let cancelled=0, submitted;
  const server = await fakeDsh({
    'session/modelCatalog': () => ({}),
    'session/state': () => ({cursor:10,running:true,queue:[]}),
    'session/prompt': ({request}) => {submitted=request.content[0].text;return {accepted:true};},
    'session/wait': () => ({reason:'timeout',output:{records:[
      turnEnd(),messageFrame('assistant','later answer'),messageFrame('user','later human'),messageFrame('user',submitted),
    ]}}),
    'session/cancel': () => {cancelled++;},
  },{echoPrompt:false});
  t.after(() => server.close());
  const desktop = await connectDshDesktop({home:await fakeHome(),totalMs:100,discover:async()=>[server.address().port]});
  assert.equal(await desktop.prompt('s','queued request'),undefined);
  assert.equal(cancelled,0);
});

test('desktop API: a terminal RATE_LIMIT does not continue or retry tools',async t=>{
  const home=await fakeHome(), prompts=[];
  const end={event:{type:'turn/end',data:{reason:{kind:'error',error:{code:'RATE_LIMIT',message:'provider (429)'}}}}};
  const tool={event:{data:{message:{role:'assistant',content:[{type:'tool-call',name:'run_code'}]}}}};
  const server=await fakeDsh({
    'session/modelCatalog':()=>({}),
    'session/state':()=>({cursor:4,running:false,queue:[]}),
    'session/prompt':({request})=>{prompts.push(request.content[0].text);return {accepted:true};},
    'session/wait':()=>({reason:'idle',output:{records:[end,tool,
      {event:{data:{message:{role:'user',content:[{type:'text',text:prompts[0]}]}}}}]}}),
  });
  t.after(()=>server.close());
  const desktop=await connectDshDesktop({home,discover:async()=>[server.address().port]});
  let checkpoint;
  await assert.rejects(desktop.prompt('fixture','write',undefined,[],value=>{checkpoint=value;}),error=>
    error instanceof DshRateLimited && error.code==='rate_limited' && error.processExited===true);
  assert.equal(prompts.length,1);
  assert.deepEqual(await desktop.observeTurn('fixture',checkpoint),{state:'failed',reason:'rate_limited'});
});

test('desktop API: a repeat-tool notice is not a newer human message', async t => {
  const home = await fakeHome();
  const host = messageFrame('user', 'Host reminded the model about a repeated tool call');
  host.event.data.message.source = { kind: 'repeat-tool-reminder', form: 'notice', summary: 'One repeat' };
  let submitted, checkpoint, extra = host;
  const server = await fakeDsh({
    'session/modelCatalog': () => ({ models: [] }),
    'session/state': () => ({ cursor: 13, running: false, queue: [] }),
    'session/prompt': ({ request }) => { submitted = request.content[0].text; },
    'session/wait': () => ({ reason: 'idle', output: {
      records: [turnEnd(), messageFrame('assistant', '已登记工单。'), extra, messageFrame('user', submitted)],
    } }),
  }, { echoPrompt: false });
  t.after(() => server.close());
  const desktop = await connectDshDesktop({ home, discover: async () => [server.address().port] });
  assert.deepEqual(await desktop.prompt('session-x', '请开单', undefined, [], value => { checkpoint = value; }),
    { text: '已登记工单。', sessionId: 'session-x' });
  assert.deepEqual(await desktop.observeTurn('session-x', checkpoint), { state: 'completed', text: '已登记工单。' });
  extra = messageFrame('user', '行不行？');
  assert.equal(await desktop.observeTurn('session-x', checkpoint), undefined);
  extra.event.data.message.source = { kind: 'repeat-tool-reminder', form: 'notice' };
  assert.equal(await desktop.observeTurn('session-x', checkpoint), undefined);
});

// Exact rc.5 session/wait returns assistant-only records even during a running turn.
const activitySession='session-12345678-1234-1234-abcd-1234567890ab';
async function liveJournal(home) {
  const folder=join(home,'sessions','fixture',activitySession);
  await mkdir(folder,{recursive:true});
  const header={type:'session',version:4,id:activitySession};
  return (events,options={})=>{
    const bytes=Buffer.concat([options.header??header,...events].map(frame=>zstdCompressSync(Buffer.from(JSON.stringify(frame)+'\n'))));
    writeFileSync(join(folder,'session.v4.jsonl.zstd'),options.torn?bytes.subarray(0,-3):bytes);
  };
}
const activityFrame=(seq,type,data={})=>({seq,type,data});
const fixtureWriterFrames=(submitted)=>[
  activityFrame(4,'agent/inbox/spliced'),
  activityFrame(5,'turn/start',{turn:7}),
  activityFrame(6,'step/start',{turn:7}),
  activityFrame(7,'system/message'),
  activityFrame(8,'request/header'),
  activityFrame(9,'user/message',{role:'user',source:{kind:'user'},content:[{type:'text',text:submitted}]}),
  activityFrame(10,'user/message',{message:{role:'user',source:{kind:'skill-catalog'},content:[{type:'text',text:'redacted host context'}]}}),
  activityFrame(11,'assistant/message',{turn:7,message:{role:'assistant',content:[{type:'tool-call',name:'run_code'}]}}),
  activityFrame(12,'tool/call',{turn:7,step:1}),
];
const assistantOnlyOutput=frames=>({records:frames.filter(frame=>frame.type==='assistant/message')
  .reverse().map(event=>({seq:event.seq,event})),truncated:false});

test('DSH rc.5 assistant-only wait falls back to exact V4 activity before writer terminal',async t=>{
  const home=await fakeHome();
  t.after(()=>rm(home,{recursive:true,force:true}));
  const write=await liveJournal(home);
  let waits=0,starts=0,acceptances=0,prompts=0,cancelCalls=0,frames;
  const server=await fakeDsh({
    'session/modelCatalog':()=>({}),
    'session/state':()=>({cursor:3,running:false,queue:[]}),
    'session/prompt':({request})=>{
      prompts++;
      frames=fixtureWriterFrames(request.content[0].text);
      return {accepted:true};
    },
    'session/wait':()=>{
      waits++;
      if(waits===1) {
        assert.deepEqual([acceptances,starts],[1,0], 'accepted queue entry does not mean started');
        write(frames);
        return {reason:'timeout',state:{cursor:12,running:true},output:assistantOnlyOutput(frames)};
      }
      assert.equal(starts,1,'running is confirmed before waiting for the native terminal');
      const finished=[...frames,
        activityFrame(13,'assistant/message',{turn:7,message:{role:'assistant',content:[{type:'text',text:'fixture final'}]}}),
        activityFrame(14,'turn/end',{turn:7,reason:{kind:'completed'}})];
      write(finished);
      return {reason:'idle',state:{cursor:14,running:false},output:assistantOnlyOutput(finished)};
    },
    'session/cancel':()=>{cancelCalls++;},
  },{echoPrompt:false,proveFrames:false});
  t.after(()=>server.close());
  const desktop=await connectDshDesktop({home,discover:async()=>[server.address().port]});
  assert.deepEqual(await desktop.prompt(activitySession,'fixture writer',undefined,[],undefined,
    {accepted:()=>{acceptances++;},activity:()=>{starts++;}}),{sessionId:activitySession,text:'fixture final'});
  assert.deepEqual([starts,prompts,cancelCalls],[1,1,0]);
});

test('DSH rc.5 assistant-only observation proves active exact V4 but not a corrupted or foreign turn',async t=>{
  const home=await fakeHome();
  t.after(()=>rm(home,{recursive:true,force:true}));
  const write=await liveJournal(home);
  const text='fixture unique receipt marker';
  const checkpoint={afterSeq:3,promptDigest:createHash('sha256').update(text).digest('hex')};
  const frames=fixtureWriterFrames(text);
  let wireRunning=true, wireCursor=12;
  const server=await fakeDsh({
    'session/modelCatalog':()=>({}),
    'session/state':()=>({cursor:12,running:wireRunning,queue:[]}),
    'session/wait':()=>({reason:wireRunning?'timeout':'idle',state:{cursor:wireCursor,running:wireRunning},output:assistantOnlyOutput(frames)}),
  },{echoPrompt:false,proveFrames:false});
  t.after(()=>server.close());
  const desktop=await connectDshDesktop({home,discover:async()=>[server.address().port]});
  write(frames);
  assert.deepEqual(await desktop.observeTurn(activitySession,checkpoint),{state:'running'});
  wireRunning=false;
  assert.equal(await desktop.observeTurn(activitySession,checkpoint),undefined,'an old unfinished journal cannot make an idle Desktop active');
  wireRunning=true;
  wireCursor=3;
  assert.equal(await desktop.observeTurn(activitySession,checkpoint),undefined,'the live wait cursor must advance past the checkpoint');
  wireCursor=13;
  assert.equal(await desktop.observeTurn(activitySession,checkpoint),undefined,'journal must reach the freshly sampled running cursor');
  wireCursor=12;
  write(frames.slice(0,7));
  assert.equal(await desktop.observeTurn(activitySession,checkpoint),undefined,'prompt or host messages are not native start');
  write(frames.filter(frame=>frame.seq!==8));
  assert.equal(await desktop.observeTurn(activitySession,checkpoint),undefined,'an event gap can hide a second prompt');
  write(frames,{torn:true});
  assert.equal(await desktop.observeTurn(activitySession,checkpoint),undefined,'a torn append cannot prove the current turn');
  write(frames,{header:{type:'session',version:4,id:'another session'}});
  assert.equal(await desktop.observeTurn(activitySession,checkpoint),undefined);
  write([...frames,activityFrame(13,'turn/start',{turn:8})]);
  assert.equal(await desktop.observeTurn(activitySession,checkpoint),undefined,'a later turn does not prove that this turn runs');
  write([...frames,activityFrame(13,'user/message',{role:'user',source:{kind:'user'},content:[{type:'text',text:'different user prompt'}]})]);
  assert.equal(await desktop.observeTurn(activitySession,checkpoint),undefined,'a second user makes attribution ambiguous');
  write([...frames,activityFrame(13,'user/message',{role:'assistant',content:[]})]);
  assert.equal(await desktop.observeTurn(activitySession,checkpoint),undefined,'a malformed user message may hide another input');
  write(frames.map(frame=>frame.type==='assistant/message'?{...frame,data:{...frame.data,turn:8}}:frame));
  assert.equal(await desktop.observeTurn(activitySession,checkpoint),undefined,'an assistant frame from a different turn is not activity');
});

// Only the localhost transport and synthetic fixture cookie are regenerated.
// Both authenticated RPC responses and native event shapes came from the same
// real Mac read-only status turn. No provider call and no new prompt in replay.
async function macCapture(running) {
  const name=running?'rc5-mac-live-redacted.json':'rc5-mac-terminal-redacted.json.gz';
  const bytes=await readFile(new URL('./fixtures/dsh/'+name,import.meta.url));
  if (running) assert.equal(createHash('sha256').update(bytes).digest('hex'),
    '2077ea76369b1dfe457bbdecd524634ddab87f14473d37c2a42b59d983b7d0c9');
  const capture=JSON.parse(running?bytes:gunzipSync(bytes));
  assert.equal(capture.provenance.dshVersion,'0.2.2-rc.5');
  assert.equal(capture.wait.body.type,'server-response');
  assert.equal(capture.state.body.type,'server-response');
  const wait=capture.wait.body.result.value;
  assert.equal(wait.reason,running?'timeout':'idle');
  assert.equal(wait.state.running,running);
  assert.equal(wait.output.truncated,!running);
  assert.equal(wait.output.records.length,running?1:50);
  assert.ok(wait.output.records.every(r=>r.type==='event'&&r.event.type==='assistant/message'));
  const exact=capture.native.frames.find(frame=>frame.seq===capture.native.firstExactUserSeq);
  const message=exact.data.message??exact.data;
  assert.equal(message.role,'user');
  assert.equal(createHash('sha256').update(message.content.filter(p=>p.type==='text').map(p=>p.text).join('')).digest('hex'),
    capture.checkpoint.promptDigest);
  assert.equal(capture.native.frames.at(-1).seq,wait.state.cursor);
  assert.equal(capture.native.frames.some(e=>e.type==='turn/end'),!running);
  return capture;
}

async function macSnapshotReplay(t, capture, { torn=false }={}) {
  const home=await fakeHome();
  t.after(()=>rm(home,{recursive:true,force:true}));
  const folder=join(home,'sessions','mac-capture-fixture',capture.sessionId);
  await mkdir(folder,{recursive:true});
  // Private header values were discarded on the Mac; reconstruct only public
  // journal format and the already pseudonymized session identifier.
  const header={type:'session',version:4,id:capture.sessionId};
  const bytes=Buffer.concat([header,...capture.native.frames]
    .map(frame=>zstdCompressSync(Buffer.from(JSON.stringify(frame)+'\n'))));
  await writeFile(join(folder,'session.v4.jsonl.zstd'),torn?bytes.subarray(0,-4):bytes);
  const calls=[];
  const replay=(captured,rpcId)=>({status:captured.http,body:JSON.stringify({...captured.body,rpcId})});
  const make=key=>({request})=>{
    assert.equal(request.sessionId,capture.sessionId);
    if (key==='wait') assert.equal(request.afterSeq,capture.checkpoint.afterSeq);
    calls.push('session/'+key);
    return {[rawDshReply]:rpcId=>replay(capture[key],rpcId)};
  };
  const server=await fakeDsh({
    'session/modelCatalog':()=>{calls.push('session/modelCatalog');return {};},
    'session/state':make('state'),
    'session/wait':make('wait'),
    'session/prompt':()=>{calls.push('forbidden-prompt');},
    'session/cancel':()=>{calls.push('forbidden-cancel');},
  },{echoPrompt:false,proveFrames:false});
  t.after(()=>server.close());
  const desktop=await connectDshDesktop({home,discover:async()=>[server.address().port]});
  assert.ok(desktop);
  const result=await desktop.observeTurn(capture.sessionId,capture.checkpoint);
  assert.deepEqual(calls,['session/modelCatalog','session/state','session/wait']);
  return result;
}

test('genuine Mac DSH rc.5 replay: live status confirms the exact turn started, not a terminal or a reissue',async t=>{
  const live=await macCapture(true);
  assert.equal(live.bridgeObservation,null,'original installed adapter could not confirm activity');
  assert.equal(live.state.body.result.value.cursor,7608);
  assert.equal(live.wait.body.result.value.state.cursor,7609);
  assert.equal(live.wait.body.result.value.output.records[0].event.seq,7607);
  assert.equal(live.native.firstExactUserSeq,7606);
  assert.deepEqual(await macSnapshotReplay(t,live),{state:'running'});
});

for(const [name,mutate] of [
  ['a missing event',d=>{d.native.frames=d.native.frames.filter(e=>e.seq!==d.checkpoint.afterSeq+1);}],
  ['different user digest',d=>{d.checkpoint.promptDigest='0'.repeat(64);}],
  ['idle at sampled cursor',d=>{d.wait.body.result.value.state.running=false;}],
  ['a journal behind the sampled cursor',d=>{d.wait.body.result.value.state.cursor++;}],
  ['assistant evidence from a foreign turn',d=>{d.native.frames.find(e=>e.type==='assistant/message').data.turn+=1;}],
  ['a later turn',d=>{d.native.frames.push({seq:d.native.frames.at(-1).seq+1,type:'turn/start',data:{turn:999999}});}],
  ['a torn journal',()=>({torn:true})],
]) test('derived Mac DSH rc.5 live negative: '+name+' is not started',async t=>{
  const live=await macCapture(true);
  const options=mutate(live);
  assert.equal(await macSnapshotReplay(t,live,options),undefined);
});

test('genuine Mac DSH rc.5 replay: idle writer has exact terminal, not a fabricated redacted deliverable',async t=>{
  const saved=await macCapture(false);
  assert.equal(saved.bridgeObservation,'completed');
  // Mac sanitization assigned the same token to reasoning and final text.
  // The exact terminal is valid, but that placeholder is not a deliverable.
  assert.deepEqual(await macSnapshotReplay(t,saved),{state:'idle',completedWithoutDeliverable:true});
});

test('derived Mac DSH rc.5 terminal replay: separating final-text markers preserves exact terminal adoption',async t=>{
  const saved=await macCapture(false);
  const answer=saved.native.frames.findLast(e=>e.type==='assistant/message').data.message;
  for(const part of answer.content) {
    if(part.type==='reasoning') part.text='synthetic redacted reasoning';
    if(part.type==='text') part.text='synthetic redacted final';
  }
  assert.deepEqual(await macSnapshotReplay(t,saved),{state:'completed',text:'synthetic redacted final'});
});

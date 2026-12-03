import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { connectDshDesktop } from '../dist/core/dsh-desktop.js';

const SECRET = randomBytes(32);

// Mint a .dsh home whose browser-session secret is SECRET, so the module forges a cookie we can verify.
async function fakeHome() {
  const home = await mkdtemp(join(tmpdir(), 'dsh-home-'));
  await writeFile(join(home, '.credentials.yaml'),
    `records:\n  client-connection/browser-session:\n    kind: grant\n    payload:\n      version: 1\n      secret: ${SECRET.toString('base64url')}\n`);
  return home;
}

// A stand-in for the desktop /api: it verifies the forged cookie, then answers the session RPCs.
function fakeDsh(handlers) {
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
      const value2 = handlers[endpoint]?.(JSON.parse(body).payload.args);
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
  assert.equal(prompts[0].content[0].text, '你好');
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

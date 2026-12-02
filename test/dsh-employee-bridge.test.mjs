import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { Storage } from '../dist/core/storage.js';

const ownerToken = 'owner-fixture-only';
const bridgeToken = 'perpetua-employee-bridge-fixture';
const endpoint = '/v1/integrations/dsh/source';
const observedAt = 1_000;
const observation = { eventId: 'fixture-observation', sequence: 1, observedAt, text: 'A synthetic DSH observation' };
const fixtureEvent = { schemaVersion: 1, ...observation, evidenceDigest: createHash('sha256').update(observation.text).digest('hex') };

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  });
  return server.address().port;
}

async function setup(t) {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const kernel = new Governance(storage, { now: () => observedAt });
  const config = { ownerId: 'owner', token: ownerToken, dsh: { token: bridgeToken, sourceId: 'dsh-fixture', projectId: 'garden' } };
  const port = await listen(t, controlServer(kernel, config));
  const origin = `http://127.0.0.1:${port}`;
  const request = (token, path, data) => fetch(origin + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const versions = new Map();
  async function send(projectId, commandId, type, payload) {
    const expectedVersion = versions.get(projectId);
    const response = await request(ownerToken, '/v1/commands', {
      version: 1, projectId, commandId, type, payload, ...(expectedVersion ? { expectedVersion } : {}),
    });
    const decision = await response.json();
    assert.equal(decision.verdict, 'allow', JSON.stringify(decision));
    versions.set(projectId, decision.entityVersion);
  }
  for (const projectId of ['garden', 'studio']) {
    await send(projectId, 'create-' + projectId, 'CreateProject', { title: projectId, workspace: '/fixture' });
    await send(projectId, 'activate-' + projectId, 'ActivateCharter', { purpose: 'Receive fixture observations', reportIntervalMs: 60_000 });
  }
  await send('garden', 'grant-bridge', 'GrantFixtureSource', { sourceId: 'dsh-fixture', maxAgeMs: 5_000 });
  return { port, origin, kernel, request, send };
}

test('the Employee DSH bridge accepts observations only through a distinct token and a single current grant', async t => {
  const { kernel, request, send } = await setup(t);
  assert.throws(() => controlServer(kernel, { ownerId: 'owner', token: bridgeToken,
    dsh: { token: bridgeToken, sourceId: 'dsh-fixture', projectId: 'garden' } }), /separate token/);
  assert.equal((await request(ownerToken, endpoint)).status, 401);
  assert.equal((await request(bridgeToken, '/v1/status')).status, 401);
  assert.equal((await request(bridgeToken, '/v1/commands', { type: 'ApproveFixturePublication' })).status, 401);
  assert.equal((await request(bridgeToken, '/v1/fixture-sources/dsh-fixture/events', fixtureEvent)).status, 401);
  assert.deepEqual(await (await request(bridgeToken, endpoint)).json(), { state: 'ready', cursor: 0, replayThrough: null });
  assert.equal((await request(bridgeToken, endpoint, { ...fixtureEvent, projectId: 'studio' })).status, 400);
  assert.deepEqual(await (await request(bridgeToken, endpoint, fixtureEvent)).json(),
    { state: 'accepted', cursor: 1, projectCount: 1 });
  assert.deepEqual(await (await request(bridgeToken, endpoint, fixtureEvent)).json(),
    { state: 'duplicate', cursor: 1, projectCount: 1 });
  assert.deepEqual(kernel.observations('owner', 0).map(item => [item.projectId, item.evidenceDigest]), [['garden', fixtureEvent.evidenceDigest]]);
  assert.ok(kernel.status('owner').every(project => project.tasks.length === 0));

  await send('studio', 'grant-elsewhere', 'GrantFixtureSource', { sourceId: 'dsh-fixture', maxAgeMs: 5_000 });
  assert.equal((await request(bridgeToken, endpoint, { ...fixtureEvent, eventId: 'next', sequence: 2 })).status, 403);
  await send('studio', 'remove-other-grant', 'RevokeFixtureSource', { sourceId: 'dsh-fixture' });
  assert.deepEqual(await (await request(bridgeToken, endpoint)).json(), { state: 'ready', cursor: 1, replayThrough: null });
  await send('garden', 'revoke-bridge', 'RevokeFixtureSource', { sourceId: 'dsh-fixture' });
  assert.equal((await request(bridgeToken, endpoint)).status, 403);
  assert.equal((await request(bridgeToken, endpoint, fixtureEvent)).status, 403);
  assert.equal(kernel.observations('owner', 0).length, 1);
});

const binary = process.env.PERPETUA_TEST_DSH_BIN;
test('real DSH headless calls the Employee bridge with a controlled provider and separate credentials', {
  skip: !binary || process.platform !== 'darwin', timeout: 25_000,
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'perpetua-employee-dsh-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, 'work');
  mkdirSync(work);
  const { kernel, origin, port } = await setup(t);
  const plugin = fileURLToPath(new URL('../integrations/dsh-employee-bridge/index.mjs', import.meta.url));
  const patch = join(root, 'employee-bridge.json');
  writeFileSync(patch, JSON.stringify([{ insert: [{ id: 'perpetua-employee-bridge', name: plugin, config: { origin } }] }]));
  const flow = [
    { name: 'perpetua_source_status', input: {} },
    { name: 'perpetua_observe', input: observation },
    { name: 'perpetua_observe', input: observation },
    { name: 'perpetua_source_status', input: {} },
  ];
  let step = 0;
  const received = new Map();
  const provider = createServer(async (req, res) => {
    const input = [];
    for await (const chunk of req) input.push(chunk);
    const data = JSON.parse(Buffer.concat(input).toString());
    for (const message of data.messages ?? []) {
      for (const part of Array.isArray(message.content) ? message.content : []) {
        if (part.type === 'tool_result') received.set(part.tool_use_id, part);
      }
    }
    const next = flow[step];
    const tool = next && data.tools?.some(item => item.name === next.name);
    const messageId = 'employee-bridge-' + step;
    if (tool) step++;
    const usage = { input_tokens: 1, output_tokens: 1 };
    const frames = [
      { type: 'message_start', message: { id: messageId, type: 'message', role: 'assistant', model: data.model, content: [], stop_reason: null, stop_sequence: null, usage } },
      { type: 'content_block_start', index: 0, content_block: tool
        ? { type: 'tool_use', id: 'toolu_' + messageId, name: next.name, input: {} } : { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: tool
        ? { type: 'input_json_delta', partial_json: JSON.stringify(next.input) } : { type: 'text_delta', text: 'Fixture complete' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage },
      { type: 'message_stop' },
    ];
    res.setHeader('content-type', 'text/event-stream');
    res.end(frames.map(frame => 'event: ' + frame.type + '\ndata: ' + JSON.stringify(frame) + '\n\n').join(''));
  });
  const providerPort = await listen(t, provider);
  const profile = `(version 1) (allow default)
    (deny file-write*) (allow file-write* (subpath ${JSON.stringify(root)})) (allow file-write* (literal "/dev/null"))
    (deny network*) (allow network-outbound (remote tcp "localhost:${port}") (remote tcp "localhost:${providerPort}"))`;
  const child = spawn('/usr/bin/sandbox-exec', [
    '-p', profile, binary, 'headless', '--patch', patch, '--json', 'Use the configured Perpetua observation tools',
  ], {
    cwd: work, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: dirname(process.execPath) + ':/usr/bin:/bin',
      HOME: root, TMPDIR: root, DSH_HOME: join(root, 'dsh'),
      DEEPSEEK_API_KEY: 'fixture-key-only', DEEPSEEK_BASE_URL: `http://127.0.0.1:${providerPort}`,
      PERPETUA_DSH_BRIDGE_TOKEN: bridgeToken,
    },
  });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  });
  let output = '', errors = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { errors += chunk; });
  const [code] = await closed;
  assert.equal(code, 0, errors + '\n' + output.slice(-3_000));
  assert.equal(step, flow.length, errors + '\n' + output.slice(-3_000));
  const reports = [...received.values()].map(block => {
    assert.equal(block.is_error ?? false, false, JSON.stringify(block));
    const result = Array.isArray(block.content) ? block.content[0].text : block.content;
    return JSON.parse(result);
  });
  assert.deepEqual(reports.map(item => [item.state, item.cursor]), [
    ['ready', 0], ['accepted', 1], ['duplicate', 1], ['ready', 1],
  ]);
  assert.deepEqual(kernel.observations('owner', 0).map(item => [item.projectId, item.eventId]), [['garden', observation.eventId]]);
  assert.ok(kernel.status('owner').every(project => project.tasks.length === 0));
});

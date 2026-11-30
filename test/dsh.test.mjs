import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Store } from '../dist/store.js';

const binary = process.env.PERPETUAL_TEST_DSH_BIN;
const content = 'written by the real DSH file tool\n';

test('real DSH headless worker runs an approved task using a local provider fixture', {skip: !binary, timeout: 20_000}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'perpetual-dsh-')));
  const ws = join(root, 'workspace');
  const db = join(root, 'state.sqlite');
  mkdirSync(ws);
  let offeredWrite = false;
  let receivedToolResult = false;
  const usage = {input_tokens: 1, output_tokens: 1};
  const provider = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    const tool = request.tools?.find(tool => tool.name === 'write');
    const write = Boolean(tool && !offeredWrite);
    if (write) offeredWrite = true;
    if (request.messages.some(message => Array.isArray(message.content) && message.content.some(
      item => item.type === 'tool_result' && item.tool_use_id === 'toolu_fixture' && !item.is_error))) {
      receivedToolResult = true;
    }
    const part = write
      ? {type: 'tool_use', id: 'toolu_fixture', name: 'write', input: {}}
      : {type: 'text', text: ''};
    const delta = write
      ? {type: 'input_json_delta', partial_json: JSON.stringify({file_path: 'proof.txt', content})}
      : {type: 'text_delta', text: 'Fixture complete'};
    const frames = [
      {type: 'message_start', message: {id: 'msg-fixture', type: 'message', role: 'assistant', model: request.model, content: [], stop_reason: null, stop_sequence: null, usage}},
      {type: 'content_block_start', index: 0, content_block: part},
      {type: 'content_block_delta', index: 0, delta},
      {type: 'content_block_stop', index: 0},
      {type: 'message_delta', delta: {stop_reason: write ? 'tool_use' : 'end_turn', stop_sequence: null}, usage},
      {type: 'message_stop'},
    ];
    res.setHeader('content-type','text/event-stream');
    res.end(frames.map(frame => 'event: ' + frame.type + '\ndata: ' + JSON.stringify(frame) + '\n\n').join(''));
  });
  provider.listen(0,'127.0.0.1');
  await once(provider,'listening');
  const store = new Store(db);
  const env = {
    ...process.env,
    PERPETUAL_DSH_BIN: binary,
    PERPETUAL_DB: db,
    PERPETUAL_API_TOKEN: 'local-test-dashboard-token-value',
    DSH_HOME: join(root, 'dsh'),
    DEEPSEEK_API_KEY: 'fixture-key-only',
    DEEPSEEK_BASE_URL: 'http://127.0.0.1:' + provider.address().port,
  };
  for (const name of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy']) delete env[name];
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const child = spawn(process.execPath, [cli, 'daemon', '0'], {env, stdio: ['ignore','pipe','inherit']});
  const lines = createInterface({input: child.stdout});
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child,'exit');
      child.kill('SIGTERM');
      await exited;
    }
    provider.closeAllConnections();
    await new Promise(done => provider.close(done));
    store.close();
    rmSync(root,{recursive: true, force: true});
  });
  await Promise.race([once(lines, 'line'), once(child, 'exit').then(() => {throw new Error('Worker exited');})]);
  lines.close();
  store.addProject('fixture', ws, 4);
  store.submit('test', 'real-dsh', {
    id: 'write-proof', projectId: 'fixture', goal: 'Verify DSH integration',
    prompt: 'Write the fixed content to proof.txt', evidencePath: 'proof.txt',
    expectedSha256: createHash('sha256').update(content).digest('hex'), adapter: 'dsh', reserveUnits: 1, timeoutMs: 10_000,
  });
  store.authorize('write-proof', Date.now() + 30_000);
  for (let i = 0; i < 240 && ['queued','running'].includes(store.task('write-proof').status); i++) await sleep(50);
  assert.equal(store.task('write-proof').status, 'completed', JSON.stringify(store.events()));
  assert(offeredWrite);
  assert(receivedToolResult);
  assert.equal(readFileSync(join(ws,'proof.txt'),'utf8'), content);
});

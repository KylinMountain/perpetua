import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Store } from '../dist/store.js';

const content = 'written by a real adapter file tool\n';
const modes = [
  {adapter: 'dsh', title: 'DSH headless', binary: process.env.PERPETUAL_TEST_DSH_BIN},
  {adapter: 'acp', title: 'DSH ACP', binary: process.env.PERPETUAL_TEST_DSH_BIN, args: ['--profile','acp']},
  {adapter: 'claude', title: 'Claude Code', binary: process.env.PERPETUAL_TEST_CLAUDE_BIN, args: ['--allowedTools','Write']},
];
for (const {adapter, title, binary, args} of modes) {
  test(`real ${title} completes an approved task using a local provider fixture`,
    {skip: !binary || process.platform === 'win32' && Boolean(args), timeout: 20_000}, async t => {
      await testAdapter(t, adapter, binary, args);
    });
}

async function testAdapter(t, adapter, binary, args) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'perpetual-dsh-')));
  const ws = join(root, 'workspace');
  const db = join(root, 'state.sqlite');
  mkdirSync(ws);
  const claude = adapter === 'claude';
  let executable = binary;
  if (args) {
    const wrapper = join(root,'test-launcher.mjs');
    writeFileSync(wrapper, `#!/usr/bin/env node
import { spawn } from 'node:child_process';
const child = spawn(${JSON.stringify(binary)}, [ ...${JSON.stringify(args)}, ...process.argv.slice(2) ], {stdio:'inherit'});
child.once('error', () => { process.exitCode = 1; });
child.once('exit', (code, signal) => { process.exitCode = signal ? 1 : (code ?? 1); });
`, {mode:0o700});
    executable = wrapper;
  }
  let offeredWrite = false;
  let receivedToolResult = false;
  const usage = {input_tokens: 1, output_tokens: 1};
  const provider = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (!req.url?.startsWith('/v1/messages')) {
      res.setHeader('content-type','application/json');
      res.end('{}');
      return;
    }
    const request = JSON.parse(body);
    const tool = request.tools?.find(tool => tool.name === (claude ? 'Write' : 'write'));
    const write = Boolean(tool && !offeredWrite);
    if (write) offeredWrite = true;
    if (request.messages.some(message => Array.isArray(message.content) && message.content.some(
      item => item.type === 'tool_result' && item.tool_use_id === 'toolu_fixture' && !item.is_error))) {
      receivedToolResult = true;
    }
    const part = write
      ? {type: 'tool_use', id: 'toolu_fixture', name: tool.name, input: {}}
      : {type: 'text', text: ''};
    const delta = write
      ? {type: 'input_json_delta', partial_json: JSON.stringify({file_path: claude ? join(ws,'proof.txt') : 'proof.txt', content})}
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
  const baseURL = 'http://127.0.0.1:' + provider.address().port;
  const env = {
    ...process.env,
    [`PERPETUAL_${adapter.toUpperCase()}_BIN`]: executable,
    PERPETUAL_DB: db,
    PERPETUAL_API_TOKEN: 'local-test-dashboard-token-value',
    DSH_HOME: join(root, 'dsh'),
    DEEPSEEK_API_KEY: 'fixture-key-only',
    DEEPSEEK_BASE_URL: baseURL,
    ANTHROPIC_BASE_URL: baseURL,
    ANTHROPIC_API_KEY: 'fixture-key-only',
    ANTHROPIC_AUTH_TOKEN: '',
    CLAUDE_CONFIG_DIR: join(root,'claude'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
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
  store.submit('test', 'real-' + adapter, {
    id: 'write-proof', projectId: 'fixture', goal: 'Verify real adapter integration',
    prompt: 'Write the fixed content to proof.txt', evidencePath: 'proof.txt',
    expectedSha256: createHash('sha256').update(content).digest('hex'), adapter, reserveUnits: 1, timeoutMs: 10_000,
  });
  store.authorize('write-proof', Date.now() + 30_000);
  for (let i = 0; i < 240 && ['queued','running'].includes(store.task('write-proof').status); i++) await sleep(50);
  assert.equal(store.task('write-proof').status, 'completed', JSON.stringify(store.events()));
  assert(offeredWrite);
  assert(receivedToolResult);
  assert.equal(readFileSync(join(ws,'proof.txt'),'utf8'), content);
}

test('cancelling a real DSH turn preserves the session and prevents replay after worker restart', {
  skip: !process.env.PERPETUAL_TEST_DSH_BIN || process.platform === 'win32', timeout: 20_000,
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'perpetual-cancel-dsh-')));
  const workspace = join(root,'workspace');
  const db = join(root,'state.sqlite');
  mkdirSync(workspace);
  let contacted;
  const requestStarted = new Promise(resolve => { contacted = resolve; });
  const provider = createServer((req, res) => {
    req.resume();
    contacted();
    res.writeHead(200, {'content-type':'text/event-stream'});
    res.flushHeaders();
  });
  provider.listen(0,'127.0.0.1');
  await once(provider,'listening');
  const store = new Store(db);
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const env = {
    ...process.env, PERPETUAL_DSH_BIN:process.env.PERPETUAL_TEST_DSH_BIN,
    PERPETUAL_DB:db, DSH_HOME:join(root,'dsh'),
    DEEPSEEK_API_KEY:'fixture-key-only',
    DEEPSEEK_BASE_URL:'http://127.0.0.1:' + provider.address().port,
  };
  for (const name of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy']) delete env[name];
  const children = [];
  function run() {
    const child = spawn(process.execPath, [cli,'run-once'], {env, stdio:['ignore','pipe','inherit']});
    const exited = once(child,'exit');
    child.stdout.resume();
    children.push({child,exited});
    return {child,exited};
  }
  t.after(async () => {
    for (const {child,exited} of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await exited;
    }
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
    store.close();
    rmSync(root,{recursive:true,force:true});
  });

  store.addProject('fixture',workspace,2);
  store.submit('test','cancel-real-dsh',{
    id:'cancel-task', projectId:'fixture', goal:'Verify cancellation',
    prompt:'Start a turn', evidencePath:'proof.txt', adapter:'dsh', reserveUnits:1,
    expectedSha256:createHash('sha256').update(content).digest('hex'), timeoutMs:10_000,
  });
  store.authorize('cancel-task', Date.now()+30_000);
  const first = run();
  await Promise.race([
    requestStarted,
    first.exited.then(() => {throw new Error('DSH exited before contacting the fixture provider');}),
  ]);
  assert.equal(store.task('cancel-task').status,'running');
  store.cancel('cancel-task');
  assert.deepEqual(await first.exited,[0,null]);
  assert.equal(store.task('cancel-task').status,'unknown');
  const [dispatch] = store.report().dispatches;
  assert.match(dispatch.sessionRef, /^session-/);
  assert.equal(store.report().projects[0].committedUnits,1);

  assert.deepEqual(await run().exited,[0,null]);
  assert.equal(store.report().dispatches.length,1);
  assert.equal(store.task('cancel-task').status,'unknown');
});

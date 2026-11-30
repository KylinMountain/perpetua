import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { http } from '../dist/http.js';
import { Store } from '../dist/store.js';
import { Runner } from '../dist/runner.js';
import { configuredAdapters } from '../dist/adapter.js';

const dashboardToken = 'dashboard-fixture-token-bridge-test';
const bridgeToken = 'separate-dsh-fixture-token-value';
const buildTask = (prompt = 'bridge-proof') => ({
  goal: 'Verify the DSH bridge',
  prompt,
  evidencePath: 'proof.txt',
  expectedSha256: createHash('sha256').update(prompt).digest('hex'),
  adapter: 'fake', reserveUnits: 0,
});

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(),'perpetual-bridge-'));
  const workspace = join(root,'work');
  mkdirSync(workspace);
  const store = new Store(join(root, 'state.sqlite'));
  store.addProject('project', workspace, 10);
  store.addProject('other', workspace, 10);
  const server = http(store, dashboardToken, 0, { projectId: 'project', token: bridgeToken });
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
    rmSync(root, {recursive: true, force: true});
  });
  return {origin, store, root, workspace};
}

test('DSH ingress keeps dashboard access separate, scopes proposal fields and deduplicates events', async t => {
  const {origin, store, workspace} = await setup(t);
  const submit = (token, body) => fetch(origin + '/api/dsh/v1', {
    method: 'POST', headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json'},
    body: JSON.stringify(body),
  });
  const payload = {eventId: 'fixture', task: {...buildTask(), id: 'forged', projectId: 'other'}};
  assert.equal((await submit(dashboardToken, payload)).status, 401);
  const proposed = await (await submit(bridgeToken, payload)).json();
  assert.equal(proposed.status, 'proposed');
  assert.equal(proposed.projectId, 'project');
  assert.notEqual(proposed.taskId, 'forged');
  assert.deepEqual(await (await submit(bridgeToken, payload)).json(), proposed);
  assert.equal((await submit(bridgeToken, {...payload, task: buildTask('changed')})).status, 409);
  assert.equal((await submit(bridgeToken, {...payload, task: buildTask('x'.repeat(33_000))})).status, 413);
  const auth = {headers: {authorization: 'Bearer ' + bridgeToken}};
  assert.equal((await fetch(origin + '/api/report', auth)).status, 401);
  assert.equal((await fetch(origin + '/api/dsh/v1?eventId=not-mine', auth)).status, 404);
  assert.equal(store.claim('run', ['fake']), undefined);
  store.authorize(proposed.taskId, Date.now() + 600_000);
  await new Runner(store, configuredAdapters({})).once(new AbortController().signal);
  const status = await (await fetch(origin + '/api/dsh/v1?eventId=fixture', auth)).json();
  assert.equal(status.status, 'completed');
  assert.equal(readFileSync(join(workspace,'proof.txt'),'utf8'), 'bridge-proof');
});

const binary = process.env.PERPETUAL_TEST_DSH_BIN;
test('real DSH profile mounts the Cordis bridge and calls proposal and status tools', {skip: !binary, timeout: 20_000}, async t => {
  const {origin, store, root, workspace} = await setup(t);
  const plugin = fileURLToPath(new URL('../integrations/dsh-bridge/index.mjs', import.meta.url));
  const patch = join(root, 'bridge.json');
  writeFileSync(patch, JSON.stringify([{insert: [{id: 'perpetual-dsh-bridge', name: plugin, config: {origin}}]}]));
  let step = 0;
  const toolResults = [];
  const provider = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw);
    const content = request.messages?.flatMap(message => Array.isArray(message.content) ? message.content : []) ?? [];
    for (const block of content.filter(item => item.type === 'tool_result')) {
      if (!toolResults.some(item => item.tool_use_id === block.tool_use_id)) toolResults.push(block);
    }
    const next = ['perpetual_propose','perpetual_propose','perpetual_status'][step];
    const call = next && request.tools?.some(tool => tool.name === next);
    if (call) step++;
    const id = 'toolu_bridge_' + step;
    const input = {eventId: 'bridge-fixture', ...(next === 'perpetual_propose' ? {task: buildTask()} : {})};
    const usage = {input_tokens:1, output_tokens:1};
    const frames = [
      {type:'message_start', message:{id:'msg-bridge',type:'message',role:'assistant',model:request.model,content:[],stop_reason:null,stop_sequence:null,usage}},
      {type:'content_block_start', index:0, content_block:call ? {type:'tool_use', id, name:next, input:{}} : {type:'text',text:''}},
      {type:'content_block_delta', index:0, delta:call ? {type:'input_json_delta',partial_json:JSON.stringify(input)} : {type:'text_delta',text:'Fixture complete'}},
      {type:'content_block_stop', index:0},
      {type:'message_delta', delta:{stop_reason:call?'tool_use':'end_turn',stop_sequence:null},usage},
      {type:'message_stop'},
    ];
    res.setHeader('content-type','text/event-stream');
    res.end(frames.map(frame => 'event: '+frame.type+'\ndata: '+JSON.stringify(frame)+'\n\n').join(''));
  });
  provider.listen(0, '127.0.0.1');
  await once(provider,'listening');
  const env = {
    ...process.env, DSH_HOME:join(root,'dsh'), DEEPSEEK_API_KEY:'fixture-key-only',
    DEEPSEEK_BASE_URL:'http://127.0.0.1:'+provider.address().port, PERPETUAL_DSH_BRIDGE_TOKEN:bridgeToken,
  };
  for (const name of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy']) delete env[name];
  const child = spawn(binary, ['headless','--patch',patch,'--json','Use the available Perpetual tools'], {
    cwd:workspace, env, stdio:['ignore','pipe','pipe'],
  });
  const exited = once(child,'exit');
  const output = createInterface({input:child.stdout});
  const errors = [];
  child.stderr.setEncoding('utf8').on('data',chunk=>errors.push(chunk));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
  });
  const events = [];
  for await (const line of output) events.push(line);
  assert.deepEqual(await exited,[0,null],errors.join(''));
  assert.equal(step,3, events.join('\n') + errors.join(''));
  assert.equal(toolResults.length,3, JSON.stringify(toolResults));
  assert(toolResults.every(item => !item.is_error), JSON.stringify(toolResults));
  const tasks = store.report().tasks;
  assert.equal(tasks.length,1);
  assert.equal(tasks[0].status,'proposed');
  assert.equal(store.claim('bridge-worker',['fake']),undefined);
});

const superAgentDir = process.env.PERPETUAL_TEST_SUPERAGENT_DIR;
test('pinned Super Agent bundle and the bridge coexist in a real DSH Web profile', {
  skip: !binary || !superAgentDir, timeout: 45_000,
}, async t => {
  const {origin, store, root, workspace} = await setup(t);
  const env = {...process.env, DSH_HOME:join(root,'web-home'), PERPETUAL_DSH_BRIDGE_TOKEN:bridgeToken};
  const original = 'perpetual-web';
  async function runDsh(...args) {
    const child = spawn(binary, args, {cwd:workspace, env, stdio:['ignore','pipe','pipe']});
    const exited = once(child,'exit');
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => stdout += chunk);
    child.stderr.setEncoding('utf8').on('data', chunk => stderr += chunk);
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    });
    return {child, exited, log:() => (stdout + '\n' + stderr).replace(/([?&]token=)[^&\s]+/g, '$1[redacted]')};
  }
  const created = await runDsh(original, '--from-default-profile', 'web', '--dump-config');
  assert.deepEqual(await created.exited, [0,null], created.log());
  const installed = await runDsh('plugin', '--profile', original, 'add', 'link:' + superAgentDir);
  assert.deepEqual(await installed.exited, [0,null], installed.log());

  const dshPort = createServer();
  dshPort.listen(0,'127.0.0.1');
  await once(dshPort,'listening');
  const port = dshPort.address().port;
  await new Promise(resolve => dshPort.close(resolve));
  const plugin = fileURLToPath(new URL('../integrations/dsh-bridge/index.mjs', import.meta.url));
  const patch = join(root, 'web-bridge.json');
  const probe = join(root, 'probe.mjs');
  const marker = join(root, 'tools-mounted');
  writeFileSync(probe, `
    import { writeFileSync } from 'node:fs';
    export const inject = ['tools'];
    export function apply(ctx) {
      const observe = () => {
        if (ctx.tools.get('perpetual_propose') && ctx.tools.get('perpetual_status')) {
          writeFileSync(${JSON.stringify(marker)}, 'ready');
        }
      };
      ctx.on('tools/change', observe);
      observe();
    }
  `);
  writeFileSync(patch, JSON.stringify([
    {id:'dsh-superagent',config:{stateDir:join(root,'superagent-state')}},
    {insert:[
      {id:'perpetual-dsh-bridge',name:plugin,config:{origin}},
      {id:'perpetual-bridge-probe',name:probe},
    ]},
  ]));
  const web = await runDsh(original,'--patch',patch,'--no-open','--host','127.0.0.1','--port',String(port));
  const {setTimeout: sleep} = await import('node:timers/promises');
  const address = 'http://127.0.0.1:' + port + '/orchestrator/api/state';
  let state;
  for (let count = 0; count < 100 && web.child.exitCode === null; count++) {
    const result = await fetch(address, {
      headers:{'x-orchestrator-request':'1'}, signal:AbortSignal.timeout(1000),
    }).catch(() => undefined);
    if (result?.ok) {
      state = await result.json();
      if (existsSync(marker)) break;
    }
    await sleep(100);
  }
  assert(state && typeof state === 'object', web.log());
  assert(existsSync(marker), web.log());
  assert.notEqual(web.child.exitCode, 1, web.log());
  web.child.kill('SIGTERM');
  await web.exited;

  const response = await fetch(origin + '/api/dsh/v1', {
    method:'POST', headers:{authorization:'Bearer '+bridgeToken,'content-type':'application/json'},
    body:JSON.stringify({eventId:'after-dsh-stop',task:buildTask()}),
  });
  assert.equal(response.status,200);
  const {taskId} = await response.json();
  store.authorize(taskId, Date.now() + 60_000);
  await new Runner(store, configuredAdapters({})).once(new AbortController().signal);
  assert.equal(store.task(taskId).status,'completed');
});

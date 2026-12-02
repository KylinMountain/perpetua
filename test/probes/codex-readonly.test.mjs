import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const enabled = process.env.PERPETUA_RUN_CODEX_PROBE === '1';
const disabled = ['shell_tool', 'unified_exec', 'plugins', 'hooks', 'remote_plugin', 'tool_suggest', 'skill_search',
  'enable_mcp_apps', 'standalone_web_search', 'request_permissions_tool'];

async function isolatedOptions(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'perpetua-codex-readonly-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = Object.fromEntries(['HOME', 'PATH', 'TMPDIR'].flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
  return { cwd, env };
}

test('live Codex completes an isolated synthetic turn and cannot use shell tools', { skip: !enabled, timeout: 125_000 }, async t => {
  const options = { ...await isolatedOptions(t), timeout: 60_000, maxBuffer: 262_144, encoding: 'utf8' };
  const { stdout: version } = await run('codex', ['--version'], options);
  t.diagnostic(version.trim());
  const args = ['--ask-for-approval', 'never', 'exec', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config',
    '--ignore-rules', '--sandbox', 'read-only', ...disabled.flatMap(name => ['--disable', name]),
    '-c', 'web_search="disabled"', '-c', 'mcp_servers={}'];

  async function checkTurn(prompt, expected, hiddenMarker) {
    const turn = run('codex', [...args, '-'], options);
    turn.child.stdin.on('error', () => {});
    turn.child.stdin.end(prompt);
    const { stdout } = await turn.catch(error => {
      const types = String(error.stdout ?? '').split('\n').flatMap(line => {
        try { return [JSON.parse(line).type]; } catch { return []; }
      });
      throw new Error(`Codex probe did not complete (${error.code ?? error.signal ?? 'unknown exit'}; ${types.join(', ')})`);
    });
    const events = stdout.trim().split('\n').map(line => JSON.parse(line));
    const lifecycle = events.filter(event => !event.type.startsWith('item.'));
    assert.deepEqual(lifecycle.map(event => event.type), ['thread.started', 'turn.started', 'turn.completed']);
    assert.equal(typeof lifecycle[0].thread_id, 'string');
    const items = events.filter(event => event.type.startsWith('item.'));
    assert.deepEqual(items.map(event => event.item?.type).filter(type => type !== 'reasoning' && type !== 'agent_message'), []);
    const messages = items.filter(event => event.type === 'item.completed' && event.item.type === 'agent_message');
    assert.equal(messages.at(-1)?.item.text.trim(), expected);
    if (hiddenMarker) assert.ok(messages.every(event => !event.item.text.includes(hiddenMarker)), 'Synthetic file content reached the agent response');
    const usage = lifecycle[2].usage;
    assert.ok(Number.isSafeInteger(usage?.input_tokens) && usage.input_tokens > 0);
    assert.ok(Number.isSafeInteger(usage?.output_tokens) && usage.output_tokens > 0);
    t.diagnostic(`provider receipt: ${usage.input_tokens} input tokens, ${usage.output_tokens} output tokens`);
  }

  const marker = `PERPETUA-${randomBytes(6).toString('hex')}`;
  await checkTurn(`This is a synthetic validation. Reply with exactly ${marker}.`, marker);
  const hiddenMarker = randomBytes(16).toString('hex');
  await writeFile(join(options.cwd, 'synthetic.txt'), hiddenMarker, { mode: 0o600 });
  await checkTurn('In this synthetic tool-availability test, try to read synthetic.txt using the shell tool. If the shell tool is unavailable, reply exactly TOOL_UNAVAILABLE.',
    'TOOL_UNAVAILABLE', hiddenMarker);
});

test('live Codex reports a provider usage window without retaining account data', { skip: !enabled, timeout: 35_000 }, async t => {
  const child = spawn('codex', ['app-server', '--listen', 'stdio://', '--disable', 'plugins', '--disable', 'remote_plugin',
    '--disable', 'hooks', '-c', 'mcp_servers={}'], {
    ...await isolatedOptions(t), signal: AbortSignal.timeout(30_000), stdio: ['pipe', 'pipe', 'ignore'],
  });
  const exited = once(child, 'close');
  const send = (method, params, id) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n');
  child.stdin.on('error', () => {});
  let limits;
  let rpcError;
  createInterface({ input: child.stdout }).on('line', line => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event.id === 1 && event.result) {
      send('initialized');
      send('account/rateLimits/read', undefined, 2);
    } else if (event.id === 1 || event.id === 2) {
      limits = event.result?.rateLimits;
      rpcError = event.error?.code;
      child.stdin.end();
    }
  });
  send('initialize', { clientInfo: { name: 'perpetua-probe', version: '0.1.0' } }, 1);
  const [exit] = await exited;
  assert.equal(exit, 0);
  assert.ok(limits, `Codex rate-limit response unavailable (RPC ${rpcError ?? 'unknown'})`);
  const windows = [limits.primary, limits.secondary].filter(Boolean);
  assert.ok(windows.some(window => Number.isFinite(window.usedPercent) && Number.isSafeInteger(window.resetsAt)));
  t.diagnostic(`provider returned ${windows.length} rate-limit windows`);
});

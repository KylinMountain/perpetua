import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { codexTextArgs } from '../../dist/core/codex-text.js';
import { codexEnvironment, readCodexQuota } from '../../dist/core/codex-quota.js';

const run = promisify(execFile);
const enabled = process.env.PERPETUA_RUN_CODEX_PROBE === '1';

async function isolatedOptions(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'perpetua-codex-readonly-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return { cwd, env: codexEnvironment() };
}

test('live Codex completes an isolated synthetic turn and cannot use shell tools', { skip: !enabled, timeout: 125_000 }, async t => {
  const options = { ...await isolatedOptions(t), timeout: 60_000, maxBuffer: 262_144, encoding: 'utf8' };
  const { stdout: version } = await run('codex', ['--version'], options);
  t.diagnostic(version.trim());
  async function checkTurn(prompt, expected, hiddenMarker) {
    const turn = run('codex', codexTextArgs, options);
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

test('live Codex reports a provider usage window without retaining account data', { skip: !enabled, timeout: 8_000 }, async t => {
  const reading = await readCodexQuota('codex', t.signal);
  assert.ok(reading, 'Codex rate-limit response unavailable');
  t.diagnostic(`provider returned ${reading.windows.length} rate-limit windows`);
});

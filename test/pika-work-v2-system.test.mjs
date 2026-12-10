import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const fixture = new URL('./fixtures/pika-work-v2-scripted-claude.mjs', import.meta.url);
const token = 'pika-work-v2-isolated-loopback-only';

async function system(t, options = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'perpetua-work-v2-'));
  const home = join(root, 'home');
  await mkdir(home);
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  const binary = join(root, 'scripted-claude');
  await writeFile(binary, '#!' + process.execPath + '\n' + await readFile(fixture, 'utf8'), { mode: 0o700 });
  // Whitelisted environment: no model, Feishu or WeChat credentials and no existing Owner DB.
  const env = { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: root, DSH_HOME: join(home, '.dsh'), QA_WORK_V2_ROOT: root,
    PERPETUA_EMPLOYEE_DB: join(root, 'data', 'employee.sqlite'), PERPETUA_NOTIFY: '0',
    PERPETUA_AGENT_CLAUDE_BIN: binary, PERPETUA_AGENT_DSH_BIN: '/usr/bin/false',
    PERPETUA_AGENT_CODEX_BIN: '/usr/bin/false', PERPETUA_CONTROL_TOKEN: token, PERPETUA_LOCAL_SLOTS: '1',
    ...(options.noFallback ? { PERPETUA_WORK_RESCAN_MS: '0' } : {}) };
  let child, exited, url, stderr = '';
  const stop = async () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 10_500);
    try { await exited; } finally { clearTimeout(force); }
  };
  t.after(async () => { await stop(); await rm(root, { recursive: true, force: true }); });
  async function request(path, input, { status = 200, authenticated = true } = {}) {
    const response = await fetch(url + path, { signal: AbortSignal.timeout(4000),
      headers: { ...(authenticated ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json' },
      ...(input === undefined ? {} : { method: 'POST', body: JSON.stringify(input) }) });
    const payload = await response.json();
    assert.equal(response.status, status, path + ': ' + JSON.stringify(payload));
    return payload;
  }
  async function until(label, check, ms = 7000) {
    const deadline = Date.now() + ms;
    do {
      const result = await check();
      if (result) return result;
      await delay(50);
    } while (Date.now() < deadline);
    assert.fail('Timed out waiting for ' + label + '\n' + stderr);
  }
  async function start() {
    child = spawn(process.execPath, [cli, 'employee', 'start', '0'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    exited = once(child, 'exit');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8000); });
    const lines = createInterface({ input: child.stdout });
    let timer;
    try {
      const [line] = await Promise.race([once(lines, 'line'), exited.then(() => { throw new Error('Daemon exited: ' + stderr); }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Daemon did not listen: ' + stderr)), 8000); })]);
      const info = JSON.parse(line);
      assert.equal(info.kind, 'employee.listening');
      url = 'http://127.0.0.1:' + info.address.port;
    } finally { clearTimeout(timer); }
    await until('healthy daemon', async () => (await request('/v1/runtime/health')).state === 'ready');
  }
  const trace = async () => (await readFile(join(root, 'trace'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  })).split('\n').filter(Boolean);
  const gate = name => writeFile(join(root, name), 'open');
  await start();
  return { root, request, until, trace, gate, start, stop };
}

async function project(s, projectId, department = 'engineering') {
  const workspace = join(s.root, projectId);
  await mkdir(workspace);
  let expectedVersion;
  for (const [type, payload] of [
    ['CreateProject', { title: projectId, workspace }],
    ['ActivateCharter', { purpose: 'Only fixture work', reportIntervalMs: 60000 }],
    ['RecordProjectDirective', { kind: 'handover', payload: { department } }],
  ]) {
    const result = await s.request('/v1/commands', { version: 1, commandId: projectId + '-' + type, projectId,
      type, payload, ...(expectedVersion === undefined ? {} : { expectedVersion }) });
    assert.equal(result.verdict, 'allow', JSON.stringify(result));
    expectedVersion = (await s.request('/v1/status')).projects.find(p => p.id === projectId).version;
  }
  return workspace;
}

function engineering(projectId, label) {
  return { projectId, goal: 'Pika QA ' + label + ' — create a local marker', workspace: 'main',
    session: { mode: 'new', tool: 'claude' }, operationId: 'work-v2-test-' + label.toLowerCase() };
}

test('Pika v2 Web: explicit ticket status is read-only while the secretary and local worker are both busy', { timeout: 30_000 }, async t => {
  const s = await system(t);
  const projectId = 'qa-status';
  await project(s, projectId);
  for (const role of ['secretary', 'engineering']) await s.request('/v1/agents/assignments', { role, agent: 'claude' });

  const { ticketKey } = await s.request('/v1/engineering/dispatch', engineering(projectId, 'ALPHA'));
  assert.match(ticketKey, /^[A-Z]{2,5}-\d+$/);
  await s.until('worker subprocess for the first ticket', async () => (await s.trace()).includes('engineering:ALPHA:start'));
  const chatId = 'qa-held-secretary';
  await s.request('/v1/secretary/messages', { messageId: chatId, text: '你在吗？今天先聊一句。' });
  await s.until('secretary subprocess', async () => (await s.trace()).includes('secretary:start'));

  const endpoint = '/v1/tickets/' + ticketKey + '/status';
  await s.request(endpoint, undefined, { status: 401, authenticated: false });
  await s.request('/v1/tickets/ZZ-987654321/status', undefined, { status: 404 });
  const first = await s.request(endpoint);
  assert.equal(first.key, ticketKey);
  assert.equal(first.recordKind, 'engineering');
  assert.match(first.title, /Pika QA ALPHA/);
  assert.equal(first.status, 'in_progress');
  assert.deepEqual(await s.request(endpoint), first);
  const receipt = await s.request('/v1/secretary/messages/' + chatId + '/receipt');
  assert.notEqual(receipt.replyState, 'answered');
  assert.deepEqual(receipt.domainCommands, []);
  assert.equal((await s.request('/v1/engineering?projectId=' + projectId)).deliveries.length, 1);
  assert.deepEqual(await s.trace(), ['engineering:ALPHA:start', 'secretary:start']);

  await s.gate('ALPHA');
  await s.gate('secretary');
  await s.until('independent work handback', async () => (await s.request(endpoint)).status === 'in_review');
  await s.until('chat turn completes', async () =>
    (await s.request('/v1/secretary/messages/' + chatId + '/receipt')).replyState === 'answered');
});

test('Pika v2 Work: second engineering ticket wakes without scans, waits for the only slot, then runs once and survives replay and restart', { timeout: 40_000 }, async t => {
  const s = await system(t, { noFallback: true });
  const workspaceA = await project(s, 'qa-worker-a');
  const workspaceB = await project(s, 'qa-worker-b');
  await s.request('/v1/agents/assignments', { role: 'engineering', agent: 'claude' });
  const dispatch = '/v1/engineering/dispatch';
  const inputA = engineering('qa-worker-a', 'ALPHA');
  const inputB = engineering('qa-worker-b', 'BETA');
  const a = await s.request(dispatch, inputA);
  await s.until('first attempt occupies the only slot', async () => (await s.trace()).includes('engineering:ALPHA:start'));
  const b = await s.request(dispatch, inputB);
  assert.notEqual(a.ticketKey, b.ticketKey);
  const view = '/v1/engineering?projectId=';
  assert.equal((await s.request(view + inputB.projectId)).deliveries[0].status, 'todo');
  assert.deepEqual(await s.trace(), ['engineering:ALPHA:start']);
  assert.equal((await s.request(dispatch, inputB)).reportId, b.reportId);
  assert.equal((await s.request(dispatch, { ...inputB, goal: 'changed goal' }, { status: 409 })).reason,
    'operation_payload_conflict');

  await s.gate('ALPHA');
  await s.until('second attempt starts after slot release', async () => (await s.trace()).includes('engineering:BETA:start'));
  assert.deepEqual(await s.trace(), ['engineering:ALPHA:start', 'engineering:ALPHA:end', 'engineering:BETA:start']);
  assert.equal(await readFile(join(workspaceA, 'qa-result.txt'), 'utf8'), 'ALPHA completed\n');
  await s.gate('BETA');
  await s.until('both reports are available for review', async () =>
    (await s.request(view + inputA.projectId)).deliveries[0].state === 'in_review' &&
    (await s.request(view + inputB.projectId)).deliveries[0].state === 'in_review');
  assert.equal(await readFile(join(workspaceB, 'qa-result.txt'), 'utf8'), 'BETA completed\n');

  await s.stop();
  await s.start();
  assert.equal((await s.request(dispatch, inputA)).reportId, a.reportId);
  assert.equal((await s.request(dispatch, inputB)).reportId, b.reportId);
  for (const [key, input] of [[a.ticketKey, inputA], [b.ticketKey, inputB]]) {
    const detail = await s.request('/v1/tickets/' + key);
    assert.equal(detail.events.filter(event => event.kind === 'start').length, 1);
    assert.equal((await s.request(view + input.projectId)).deliveries.length, 1);
  }
  assert.deepEqual(await s.trace(), ['engineering:ALPHA:start', 'engineering:ALPHA:end', 'engineering:BETA:start', 'engineering:BETA:end']);
});

test('Pika v2 Web: Lab and Content status reflect the board and leave the real publication boundary untouched', { timeout: 40_000 }, async t => {
  const s = await system(t, { noFallback: true });
  await project(s, 'qa-work-v2-lab', 'lab');
  await project(s, 'qa-work-v2-ops', 'operations');
  for (const role of ['secretary', 'operations.writer', 'operations.reviewer', 'lab']) {
    await s.request('/v1/agents/assignments', { role, agent: 'claude' });
  }
  await s.request('/v1/secretary/messages', { messageId: 'qa-captured-idea', text: '/记想法 看看这次本地记录能不能核对' });
  const [{ id }] = (await s.request('/v1/lab')).ideas;
  await s.request('/v1/secretary/messages', { messageId: 'qa-lab-request',
    text: '/研究 qa-work-v2-lab ' + id + ' 1 1 | Pika QA 本地研究 | 留下结论和边界' });
  const research = await s.until('Lab has a saved conclusion', async () => {
    const entry = await s.request('/v1/lab/ideas/' + id);
    return entry.status === 'in_review' && entry;
  });
  assert.match(JSON.stringify(research), /Pika QA 研究结论/);
  await s.request('/v1/secretary/messages', { messageId: 'qa-ops-request', text: '把这次亲身经验整理成一篇文章，只用我给的文字。' });
  const draft = await s.until('Content has written and independently reviewed the Markdown', async () => {
    const { drafts } = await s.request('/v1/operations');
    const d = drafts[0];
    if (d && (await s.request('/v1/operations/drafts/' + d.directiveId + '/lifecycle')).job?.state === 'complete') return d;
  });
  const draftPath = '/v1/operations/drafts/' + draft.directiveId;
  assert.match((await s.request(draftPath + '/text')).text, /没有验证线上账号/);
  const lifecycle = await s.request(draftPath + '/lifecycle');
  assert.equal(lifecycle.review?.state, 'passed');
  assert.equal(lifecycle.publication?.phase, 'awaiting_upload_approval');
  assert.equal(lifecycle.publication?.publicArticle, null);
  assert.equal(lifecycle.pendingUploadCheck, undefined);
  assert.equal(lifecycle.lateUploadReceipt, undefined);
  const { cards } = await s.request('/v1/tickets');
  for (const [recordKind, projectId] of [['exploration', 'qa-work-v2-lab'], ['draft', 'qa-work-v2-ops']]) {
    const matches = cards.filter(item => item.recordKind === recordKind && item.projectId === projectId);
    assert.equal(matches.length, 1);
    const [card] = matches;
    const status = await s.request('/v1/tickets/' + card.key + '/status');
    assert.equal(status.recordKind, recordKind);
    assert.equal(status.key, card.key);
    assert.equal(status.title, card.title);
    assert.equal(status.status, 'in_review');
    assert.equal(status.status, card.status);
    assert.equal(status.statusNote, card.statusNote);
  }
  assert.deepEqual(await s.trace(), ['research:completed', 'secretary:write-request', 'write:completed', 'review:completed']);
});

test('Pika v2 Secretary: one natural-language message yields two stable commands; the unresolved third creates no ticket', { timeout: 40_000 }, async t => {
  const s = await system(t, { noFallback: true });
  await project(s, 'qa-command-a');
  await project(s, 'qa-command-b');
  for (const role of ['secretary', 'engineering']) await s.request('/v1/agents/assignments', { role, agent: 'claude' });
  const message = { messageId: 'qa-bundled-owner-message',
    text: '帮我分别跟进这两件研发事，A 和 B 各生成一个标记；还有第三件，项目我之后再告诉你。' };
  const endpoint = '/v1/secretary/messages';
  const receipt = endpoint + '/' + message.messageId + '/receipt';
  await s.request(endpoint, message);
  const admitted = await s.until('two associated durable command receipts', async () => {
    const result = await s.request(receipt);
    return result.replyState === 'answered' && result.domainCommands.length === 2 &&
      result.domainCommands.every(command => command.state === 'completed' && command.commandAccepted === 1) && result;
  });
  const keys = admitted.domainCommands.map(item => item.ticketKey);
  assert.equal(new Set(keys).size, 2);
  for (const key of keys) assert.match(key, /^[A-Z]{2,5}-\d+$/);
  await s.until('first worker starts but does not complete', async () => (await s.trace()).includes('engineering:ALPHA:start'));
  assert.equal((await s.request('/v1/tickets/' + keys[0] + '/status')).status, 'in_progress');
  assert.equal((await s.request('/v1/tickets/' + keys[1] + '/status')).status, 'todo');
  assert.ok(!(await s.trace()).includes('engineering:ALPHA:end'), 'ack did not wait for Work completion');
  await s.gate('ALPHA');
  await s.gate('BETA');
  await s.until('both original tickets have their own handback', async () => {
    const results = await Promise.all(keys.map(key => s.request('/v1/tickets/' + key + '/status')));
    return results.every(item => item.status === 'in_review');
  });
  const messages = (await s.request(endpoint)).messages.filter(item => item.id === message.messageId);
  assert.equal(messages.length, 1);
  assert.match(messages[0].reply, /第三项/);
  const count = async () => (await s.request('/v1/tickets')).cards.filter(item => item.recordKind === 'engineering').length;
  assert.equal(await count(), 2);

  await s.stop();
  await s.start();
  await s.request(endpoint, message);
  assert.deepEqual(await s.request(receipt), admitted);
  await s.request(endpoint, { ...message, text: message.text + '改同一条。' }, { status: 409 });
  assert.equal(await count(), 2);
  const trace = await s.trace();
  for (const event of ['secretary:bundle-registered', 'engineering:ALPHA:start', 'engineering:ALPHA:end',
    'engineering:BETA:start', 'engineering:BETA:end']) {
    assert.equal(trace.filter(item => item === event).length, 1, event);
  }
});

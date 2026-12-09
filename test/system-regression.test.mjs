import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const fake = new URL('./fixtures/system-scripted-claude.mjs', import.meta.url);
const token = 'isolated-local-system-regression-only';

async function system(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'perpetua-system-'));
  const home = join(root, 'home');
  await mkdir(home);
  const agent = join(root, 'scripted-claude');
  await writeFile(agent, '#!' + process.execPath + '\n' + await readFile(fake, 'utf8'));
  await chmod(agent, 0o700);
  // The executable has no .mjs extension; a private package scope makes it ESM.
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  const trace = join(root, 'trace');
  const env = { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: root, DSH_HOME: join(home, '.dsh'),
    PERPETUA_EMPLOYEE_DB: join(root, 'data', 'employee.sqlite'), PERPETUA_NOTIFY: '0',
    PERPETUA_AGENT_CLAUDE_BIN: agent, PERPETUA_AGENT_DSH_BIN: '/usr/bin/false',
    PERPETUA_AGENT_CODEX_BIN: '/usr/bin/false', PERPETUA_CONTROL_TOKEN: token, QA_TRACE: trace };
  let child, exited, address, log = '';
  const stop = async () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const killer = setTimeout(() => child.kill('SIGKILL'), 10_500);
    try { await exited; } finally { clearTimeout(killer); }
  };
  t.after(async () => { await stop(); await rm(root, { recursive: true, force: true }); });
  const start = async () => {
    child = spawn(process.execPath, [cli, 'employee', 'start', '0'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    exited = once(child, 'exit');
    child.stderr.on('data', chunk => { log = (log + chunk).slice(-8000); });
    const lines = createInterface({ input: child.stdout });
    const listening = Promise.race([once(lines, 'line'), exited.then(() => { throw new Error('Daemon exited: ' + log); })]);
    let timer;
    try {
      const [line] = await Promise.race([listening, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Daemon did not listen: ' + log)), 8000);
      })]);
      const info = JSON.parse(line);
      assert.equal(info.kind, 'employee.listening');
      address = 'http://127.0.0.1:' + info.address.port;
    } finally { clearTimeout(timer); }
    await poll('healthy daemon', async () => (await request('/v1/runtime/health')).state === 'ready');
  };
  const request = async (path, input, expected = 200) => {
    const response = await fetch(address + path, { signal: AbortSignal.timeout(4000), headers: {
      Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
    }, ...(input === undefined ? {} : { method: 'POST', body: JSON.stringify(input) }) });
    const payload = await response.json();
    assert.equal(response.status, expected, path + ': ' + JSON.stringify(payload));
    return payload;
  };
  async function poll(label, check, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    do {
      const result = await check();
      if (result) return result;
      await delay(120);
    } while (Date.now() < deadline);
    assert.fail('Timed out waiting for ' + label + '\n' + log);
  }
  const chat = (messageId, text, expected) => request('/v1/secretary/messages', { messageId, text }, expected);
  const receipt = messageId => request('/v1/secretary/messages/' + messageId + '/receipt');
  const reply = async messageId => poll('reply for ' + messageId, async () => {
    const value = await receipt(messageId);
    if (value.replyState === 'failed') {
      const { messages } = await request('/v1/secretary/messages');
      assert.fail(JSON.stringify(messages.find(m => m.id === messageId)));
    }
    return value.replyState === 'answered' && value;
  });
  await start();
  return { root, request, stop, start, chat, receipt, reply, poll, trace };
}

async function createProject(s, projectId, department) {
  const workspace = join(s.root, projectId);
  await mkdir(workspace);
  let version;
  for (const [type, payload] of [
    ['CreateProject', { title: 'QA ' + department, workspace }],
    ['ActivateCharter', { purpose: 'Only fixture work', reportIntervalMs: 60000 }],
    ['RecordProjectDirective', { kind: 'handover', payload: { department } }],
  ]) {
    const result = await s.request('/v1/commands', { version: 1, commandId: projectId + '-' + type, projectId,
      type, payload, ...(version === undefined ? {} : { expectedVersion: version }) });
    assert.equal(result.verdict, 'allow', JSON.stringify(result));
    version = (await s.request('/v1/status')).projects.find(p => p.id === projectId).version;
  }
  return workspace;
}

test('PR #127, #112 and #121: archive browsing does not open topics; replayed oral draft reaches independent Markdown review once', { timeout: 65_000 }, async t => {
  const s = await system(t);
  await createProject(s, 'qa-ops', 'operations');
  for (const role of ['secretary', 'operations.writer', 'operations.reviewer']) {
    await s.request('/v1/agents/assignments', { role, agent: 'claude' });
  }
  const old = { source: 'qa', externalId: 'old', action: 'share', url: 'https://example.test/old',
    title: 'QA历史素材', occurredAt: Date.now() - 5 * 86400000 };
  assert.equal((await s.request('/v1/reading-signals', { signals: [old] })).received, 1);
  await s.chat('qa-browse', 'QA浏览素材：最近有哪些题？');
  await s.reply('qa-browse');
  const chat = await s.request('/v1/secretary/messages');
  assert.match(chat.messages.find(m => m.id === 'qa-browse').reply, /QA历史素材/);
  assert.deepEqual((await s.request('/v1/topic-rounds')).rounds, []);
  assert.equal((await s.request('/v1/operations')).drafts.length, 0);
  const words = 'QA口述开稿：把我的实践写成一篇稿子。';
  await s.chat('qa-draft', words);
  const admitted = await s.reply('qa-draft');
  const [draft] = await s.poll('one editorial draft', async () => {
    const { drafts } = await s.request('/v1/operations');
    return drafts.length ? drafts : undefined;
  });
  const path = '/v1/operations/drafts/' + draft.directiveId;
  await s.poll('writer and independent reviewer to finish', async () => {
    const { job } = await s.request(path + '/lifecycle');
    return job?.state === 'complete';
  });
  assert.match((await s.request(path + '/text')).text, /这是一次本地实践/);
  assert.deepEqual((await readFile(s.trace, 'utf8')).trim().split('\n'), ['write','review']);
  await s.stop();
  await s.start();
  await s.chat('qa-draft', words);
  assert.deepEqual((await s.receipt('qa-draft')).domainCommands, admitted.domainCommands);
  assert.equal((await s.request('/v1/operations')).drafts.length, 1);
  await s.chat('qa-draft', words + '另一个要求', 409);
  assert.deepEqual((await readFile(s.trace, 'utf8')).trim().split('\n'), ['write','review']);
  assert.deepEqual((await s.request('/v1/topic-rounds')).rounds, []);
});

test('PR #124 and #126: Web message identity survives daemon restart without recapturing an idea or sending two replies', { timeout: 35_000 }, async t => {
  const s = await system(t);
  const words = '/记想法 用一条实际入口回归验证重启前后行为';
  const first = (await s.chat('qa-idea', words)).receipt;
  assert.equal(first.replyState, 'answered');
  const before = await s.receipt('qa-idea');
  assert.equal(before.domainCommands.length, 1);
  assert.equal(before.domainCommands[0].domainKind, 'idea');
  await s.stop();
  await s.start();
  assert.equal((await s.chat('qa-idea', words)).receipt.replyState, 'answered');
  await s.chat('qa-idea', words + '变更原消息', 409);
  assert.deepEqual(await s.receipt('qa-idea'), before);
  const lab = await s.request('/v1/lab');
  assert.equal(lab.ideas.length, 1);
  assert.equal(lab.ideas[0].id, before.domainCommands[0].domainRef);
  const chat = await s.request('/v1/secretary/messages');
  assert.equal(chat.messages.filter(m => m.id === 'qa-idea' && m.reply).length, 1);
});

test('PR #124 and #125: idea capture does not spend a turn; explicit research returns one report after replay', { timeout: 65_000 }, async t => {
  const s = await system(t);
  await createProject(s, 'qa-lab', 'lab');
  await s.request('/v1/agents/assignments', { role: 'lab', agent: 'claude' });
  await s.chat('qa-research-idea', '/记想法 验证跨部门交接前是否已经有研究报告');
  const [{ id }] = (await s.request('/v1/lab')).ideas;
  const path = '/v1/lab/ideas/' + id;
  assert.deepEqual((await s.request(path)).explorations, []);
  const words = '/研究 qa-lab ' + id + ' 1 1 | QA研究是否能归档 | 返回有来源的观察和局限';
  await s.chat('qa-research', words);
  const first = await s.receipt('qa-research');
  assert.equal(first.domainCommands.length, 1);
  assert.equal(first.domainCommands[0].commandAccepted, 1);
  const finished = await s.poll('one completed research report', async () => {
    const detail = await s.request(path);
    return detail.status === 'in_review' && detail;
  });
  assert.equal(finished.explorations.length, 1);
  assert.match(JSON.stringify(finished), /QA研究证据/);
  await s.stop();
  await s.start();
  await s.chat('qa-research', words);
  assert.deepEqual((await s.receipt('qa-research')).domainCommands, first.domainCommands);
  assert.equal((await s.request(path)).explorations.length, 1);
  assert.equal((await readFile(s.trace, 'utf8')).trim(), 'research');
});


test('PR #124: Engineering holds the same real file delivery for Owner review across a daemon restart', { timeout: 65_000 }, async t => {
  const s = await system(t);
  const workspace = await createProject(s, 'qa-eng', 'engineering');
  for (const role of ['secretary', 'engineering']) {
    await s.request('/v1/agents/assignments', { role, agent: 'claude' });
  }
  const words = 'QA研发派单：新开一张单写一个标记文件，不要自己结单。';
  await s.chat('qa-engineering', words);
  const accepted = await s.reply('qa-engineering');
  assert.equal(accepted.domainCommands.length, 1);
  const { ticketKey } = accepted.domainCommands[0];
  assert.match(ticketKey, /^[A-Z]{2,5}-\d+$/);
  const inspect = '/v1/engineering?projectId=qa-eng';
  const delivered = await s.poll('Engineering hand-back', async () => {
    const { deliveries } = await s.request(inspect);
    return deliveries[0]?.state === 'in_review' && deliveries[0];
  });
  assert.equal(await readFile(join(workspace, 'qa-delivery.txt'), 'utf8'), 'QA real workspace change\n');
  await s.stop();
  await s.start();
  await s.chat('qa-engineering', words);
  assert.deepEqual((await s.receipt('qa-engineering')).domainCommands, accepted.domainCommands);
  const after = (await s.request(inspect)).deliveries;
  assert.equal(after.length, 1);
  assert.equal(after[0].state, 'in_review');
  assert.equal(after[0].attempt, delivered.attempt);
  assert.equal((await readFile(s.trace, 'utf8')).trim(), 'engineering');
});

test('#131: independent natural-language work can dispatch while a related turn waits in the same Web thread', { timeout: 40_000 }, async t => {
  const s = await system(t);
  await createProject(s, 'qa-eng', 'engineering');
  for (const role of ['secretary', 'engineering']) {
    await s.request('/v1/agents/assignments', { role, agent: 'claude' });
  }
  const deliveries = async () => (await s.request('/v1/engineering?projectId=qa-eng')).deliveries;
  await writeFile(s.trace, '');
  const trace = async () => (await readFile(s.trace, 'utf8')).trim().split('\n');
  const independent = 'QA独立B：另起一张研发工单记录标记文件。和上一条不是一件事。';
  const dependent = 'QA依赖C：等前面 A 的回复出来，再接着回复 A 说的那件事。';
  await s.chat('qa-a', 'QA阻塞A：等我给你补一份说明。');
  await s.poll('A reaches its model boundary', async () => (await trace()).includes('a-enter'));
  let accepted;
  try {
    await s.chat('qa-b', independent);
    accepted = await s.poll('B records its own accepted engineering command while A is still held', async () => {
      assert.equal((await s.receipt('qa-a')).replyState, 'queued');
      assert.ok(!(await trace()).includes('a-release'));
      const receipt = await s.receipt('qa-b');
      const [command] = receipt.domainCommands;
      return command?.commandAccepted === 1 && command.ticketKey && receipt;
    }, 6000);
    assert.equal(accepted.domainCommands.length, 1);
    const [{ ticketKey }] = accepted.domainCommands;
    assert.match(ticketKey, /^[A-Z0-9]+-\d+$/);
    assert.equal((await deliveries()).length, 1);
    await s.chat('qa-c', dependent);
    // The speculative model deliberately requests an existing-ticket mutation.
    // This lane must refuse it and leave C queued for the original conversation.
    await s.poll('C gets a no-effect deferral from the restricted mailbox', async () => (await trace()).includes('c-deferred'));
    assert.equal((await s.receipt('qa-a')).replyState, 'queued');
    const waiting = await s.receipt('qa-c');
    assert.equal(waiting.replyState, 'queued');
    assert.deepEqual(waiting.domainCommands, []);
    assert.ok(!(await trace()).includes('a-release'));
  } finally {
    // On a red test, let the scripted turn exit before the test tears down the daemon.
    await writeFile(s.trace + '.release-a', 'release');
  }
  await s.reply('qa-a');
  await s.reply('qa-b');
  await s.reply('qa-c');
  await s.poll('B delivers the scripted work before restart', async () => (await deliveries())[0]?.state === 'in_review');
  const order = await trace();
  assert.equal(order.filter(event => event === 'b-enter').length, 1);
  assert.equal(order.filter(event => event === 'c-deferred').length, 1);
  assert.equal(order.filter(event => event === 'c-answered').length, 1);
  assert.ok(order.indexOf('b-enter') < order.indexOf('a-release'), order.join(', '));
  assert.ok(order.indexOf('c-answered') > order.indexOf('a-release'), order.join(', '));
  await s.stop();
  await s.start();
  await s.chat('qa-b', independent);
  await s.chat('qa-c', dependent);
  assert.deepEqual((await s.receipt('qa-b')).domainCommands, accepted.domainCommands);
  assert.deepEqual((await s.receipt('qa-c')).domainCommands, []);
  assert.equal((await deliveries()).length, 1);
  assert.deepEqual(await trace(), order);
});

test('#131: restart adopts an accepted independent ticket even when the model reply did not return', { timeout: 45_000 }, async t => {
  const s = await system(t);
  await createProject(s, 'qa-eng', 'engineering');
  for (const role of ['secretary', 'engineering']) {
    await s.request('/v1/agents/assignments', { role, agent: 'claude' });
  }
  await writeFile(s.trace, '');
  const events = async () => (await readFile(s.trace, 'utf8')).trim().split('\n');
  const independent = 'QA独立B：另起一张研发工单记录标记文件。和上一条不是一件事。QA持住B答复';
  await s.chat('qa-a-restart', 'QA阻塞A：我在准备上一条的补充。');
  await s.poll('A has not returned', async () => (await events()).includes('a-enter'));
  await s.chat('qa-b-restart', independent);
  const original = await s.poll('B has admitted work but not answered', async () => {
    const receipt=await s.receipt('qa-b-restart');
    if ((await events()).includes('b-awaiting-reply') && receipt.domainCommands[0]?.commandAccepted === 1) {
      assert.equal(receipt.replyState, 'queued');
      return receipt.domainCommands;
    }
  });
  await s.stop();
  // Fault injection in the isolated test DB: the engineering write committed,
  // but the coordinator died before acknowledging its started tool intent.
  const db=new DatabaseSync(join(s.root,'data','employee.sqlite'));
  try {
    assert.equal(db.prepare(`UPDATE secretary_tool_receipts SET state='started',response=NULL,completed_at=NULL
      WHERE message_id=? AND operation_id=?`).run('qa-b-restart',original[0].operationId).changes,1);
  } finally { db.close(); }
  await s.start();
  await s.chat('qa-b-restart', independent);
  const after=await s.reply('qa-b-restart');
  assert.equal(after.domainCommands.length,1);
  assert.equal(after.domainCommands[0].commandAccepted,1);
  for (const field of ['operationId','domainKind','domainRef','domainVersion','ticketKey']) {
    assert.equal(after.domainCommands[0][field],original[0][field],field);
  }
  assert.equal((await s.request('/v1/engineering?projectId=qa-eng')).deliveries.length, 1);
  assert.equal((await events()).filter(event => event === 'b-enter').length, 1);
});


test('#131: a separate Lab request must bind an exact existing idea named by the owner', { timeout: 40_000 }, async t => {
  const s = await system(t);
  await createProject(s, 'qa-lab', 'lab');
  for (const role of ['secretary', 'lab']) await s.request('/v1/agents/assignments', { role, agent: 'claude' });
  await s.chat('qa-idea-first', '/记想法 第一条，允许做新的独立研究');
  await s.chat('qa-idea-guess', '/记想法 第二条，不允许助手猜测并自行开工');
  const { ideas } = await s.request('/v1/lab');
  const { id: first } = ideas.find(idea => JSON.stringify(idea).includes('第一条'));
  const { id: guessed } = ideas.find(idea => JSON.stringify(idea).includes('第二条'));
  await writeFile(s.trace, '');
  await writeFile(s.trace + '.guess-idea', guessed);
  const events = async () => (await readFile(s.trace, 'utf8')).trim().split('\n');
  await s.chat('qa-a-lab', 'QA阻塞A：等我把另一件事补完。');
  await s.poll('A is held before new Lab intake', async () => (await events()).includes('a-enter'));
  try {
    await s.chat('qa-lab-b', 'QA独立研究：想法 ' + first + '，请单开一轮研究，核对证据与局限。');
    const accepted=await s.reply('qa-lab-b');
    assert.equal(accepted.domainCommands.length, 1);
    assert.equal(accepted.domainCommands[0].commandAccepted, 1);
    assert.equal(accepted.domainCommands[0].domainKind, 'research');
    await s.chat('qa-lab-c', 'QA猜测研究：就按刚才说的那个再研究一下。');
    await s.poll('independent mailbox rejects guessed idea', async () => (await events()).includes('lab-guess-denied'));
    assert.equal((await s.receipt('qa-a-lab')).replyState, 'queued');
    assert.equal((await s.receipt('qa-lab-c')).replyState, 'queued');
    assert.deepEqual((await s.receipt('qa-lab-c')).domainCommands, []);
    assert.equal((await s.request('/v1/lab/ideas/'+first)).explorations.length, 1);
    assert.deepEqual((await s.request('/v1/lab/ideas/'+guessed)).explorations, []);
  } finally {
    await writeFile(s.trace + '.release-a', 'release');
  }
  await s.reply('qa-a-lab');
  await s.reply('qa-lab-c');
});

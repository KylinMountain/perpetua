import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { zstdCompressSync } from 'node:zlib';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { EngineeringDelivery } from '../dist/business/engineering/index.js';
import { EmployeeTeam } from '../dist/core/employee-team.js';
import { Governance } from '../dist/core/governance.js';
import { scopedMessageId } from '../dist/core/pika-message-store.js';
import { SecretaryAgent } from '../dist/core/secretary-agent.js';
import { Storage } from '../dist/core/storage.js';
import { WorkspaceRegistry } from '../dist/core/workspace-registry.js';

const exec = promisify(execFile);
const owner = 'owner';
const agent = { kind: 'dsh', bin: 'unused-local-test' };
const capabilities = { persistent: true, historyReadable: false, resumable: true, openable: false };
const checkpoint = { afterSeq: 104, promptDigest: 'd'.repeat(64) };
const readOnlyAnswer = text => JSON.stringify({ kind:'answer',text });

async function system(t,{firstNative,observe}={}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'pika-recovery-v2-'));
  const workspace = join(root, 'secretary');
  await mkdir(workspace);
  const dbPath = join(root, 'employee.sqlite');
  let storage = await Storage.open(dbPath);
  let daemon;
  t.after(async () => {
    await daemon?.stop();
    storage?.close();
    await rm(root, { recursive: true, force: true });
  });
  let clock = Date.parse('2026-12-04T01:00:00Z');
  const now = () => clock;
  const advance = () => { clock += 20_000; };
  let governance = new Governance(storage, { now });
  const team = new EmployeeTeam(storage.db, owner, now);
  team.initializeDefaults();
  const assigned = team.resolveRecipient({ role: 'secretary' });
  assert.equal(assigned.status, 'resolved');
  const employeeId = assigned.employeeId;
  const project = join(root, 'alpha');
  await mkdir(project);
  for (const input of [
    {type: 'CreateProject', payload: { title: 'Alpha test workspace', workspace: project }},
    {type: 'ActivateCharter', expectedVersion: 1, payload: { purpose: 'Only local fixture activity', reportIntervalMs: 60_000 }},
  ]) {
    assert.equal(governance.command(owner, { version: 1, commandId: 'qa-' + input.type, projectId: 'alpha', ...input }).verdict, 'allow');
  }

  let workspaces, delivery;
  const refreshStorageDependents = () => {
    workspaces = new WorkspaceRegistry(storage.db, owner, { dataDirectory: root, now });
    delivery = new EngineeringDelivery(storage.db, governance, owner, () => undefined, undefined, undefined, now);
  };
  refreshStorageDependents();
  async function reopen(path = dbPath) {
    storage.close();
    storage = await Storage.open(path);
    governance = new Governance(storage, { now });
    refreshStorageDependents();
    return secretaryInstance();
  }
  let firstSettled = false;
  const calls = [], observations = [];
  let respond, duringProbe, quota, selectedAgent=agent;
  function recordTurn(input, readOnly) {
    const nativeSessionId = input.sessionId ?? (!calls.length && firstNative || 'pika-fixture-dsh-' + (calls.length + 1));
    calls.push({ sessionId: input.sessionId, nativeSessionId, workspace: input.workspace,
      kind: input.agent.kind, prompt: input.prompt, readOnly });
    input.turn?.onNative?.({ backend: 'dsh', cwd: input.workspace, nativeSessionId, capabilities });
    return respond(input, nativeSessionId);
  }
  function secretaryInstance() {
    return new SecretaryAgent(storage.db, governance, owner, { workspace, now, workspaces, delivery, dispatch: request => delivery.dispatch(request),
      agent: () => selectedAgent, notify: async () => {}, checkQuota: () => quota?.(),
      // Both adapters are explicit fixture ports; nothing reads an actual user's DSH history.
      observeDshTurn: async (sessionId, exact) => {
        observations.push({ sessionId, checkpoint: exact });
        await duringProbe?.();
        if (observe) return observe(sessionId,exact);
        return firstSettled ? { state: 'completed', text: '第一轮的晚到答复：原任务并未创建工单。' } : undefined;
      },
      sessionRunning: async () => undefined,
      turn: async input => recordTurn(input, false),
      readOnlyTurn: async input => recordTurn(input, true),
    });
  }

  const source = (eventId, thread = 'lark:oc_pika_fixture:om_pika_root', binding = 'binding-a') =>
    ({ channel: 'feishu', account: 'ou_fixture_owner', binding, thread, eventId });
  const say = (secretary, eventId, words, thread, binding) => {
    const origin = source(eventId, thread, binding);
    const id = scopedMessageId(origin);
    assert.equal(secretary.say(words, id, [], origin), id);
    return id;
  };
  const startDaemon = async options => {
    storage.close();
    storage = undefined;
    daemon = await localRecoveryDaemon(root, dbPath, options);
    return daemon;
  };
  return { get storage(){return storage;}, get workspaces(){return workspaces;},
    employeeId, calls, observations, source, say, secretaryInstance, reopen, now, advance, startDaemon,
    snapshot: () => {
      const file = join(root, 'crash-point.sqlite');
      storage.db.prepare('VACUUM INTO ?').run(file);
      return file;
    },
    responder: impl => { respond = impl; },
    agent: next => { selectedAgent = next; },
    quota: impl => { quota = impl; },
    duringProbe: impl => { duringProbe = impl; },
    enqueueBrief: () => {
      const reportId = 'qa-brief-report';
      assert.equal(governance.reportFromDepartment(owner, { reportId, projectId: 'alpha', department: 'engineering',
        kind: 'result', factKey: reportId, causationId: reportId, evidenceRefs: [reportId], createdAt: now(),
        urgency: 'digest', summary: 'This is the test fixture briefing item.' }).status, 'recorded');
      const report = storage.db.prepare('SELECT sequence FROM department_reports WHERE owner_id=? AND report_id=?').get(owner, reportId);
      return Number(storage.db.prepare("INSERT INTO secretary_feed(owner_id,kind,created_at,body) VALUES (?,'morning',?,?)")
        .run(owner, now(), JSON.stringify([report.sequence])).lastInsertRowid);
    },
    releaseReceipt: () => { firstSettled = true; },
    listTickets: () => delivery.board({}),
    unrelatedTicket: () => delivery.dispatch({ projectId: 'alpha', goal: 'Not referenced in this chat: QA_UNRELATED_TICKET',
      workspace: 'main', session: { mode: 'new', tool: 'dsh' }, operationId: 'external-qa-ticket' }),
  };
}

function operation(id) {
  return 'secretary-message:' + id;
}

for (const [label, followThread] of [
  ['same Feishu thread', 'lark:oc_pika_fixture:om_pika_root'],
  ['another top-level root of the same bound Feishu DM', 'lark:oc_pika_fixture:om_pika_follow'],
]) test('Pika v2: ' + label + ' answers fresh words while the original DSH receipt is unknown', { timeout: 15_000 }, async t => {
  const s = await system(t);
  const firstProcess = s.secretaryInstance();
  const prior = '话题是青苹果，我只是记个聊天上下文。';
  s.responder(async (_input, sessionId) => ({ text: '记住了，这里说的是青苹果。', sessionId }));
  const priorId = s.say(firstProcess, 'evt-known', prior);
  assert.equal(await firstProcess.answerNext(), true);
  assert.equal(firstProcess.messageReceipt(priorId).replyState, 'answered');

  const otherId = s.say(firstProcess, 'evt-other', '仅另一线程可见：PRIVATE_OTHER_THREAD_7DE7。', 'lark:oc_another_fixture:om_other_root');
  assert.equal(await firstProcess.answerNext(), true);
  assert.equal(firstProcess.messageReceipt(otherId).replyState, 'answered');

  const earlierBindingId = s.say(firstProcess, 'evt-other-binding', '只有旧绑定能看到的 PRIVATE_OTHER_BINDING_73A.',
    followThread, 'binding-previous');
  assert.equal(await firstProcess.answerNext(), true);
  assert.equal(firstProcess.messageReceipt(earlierBindingId).replyState, 'answered');

  const lostWords = '上一件先不要重跑，等有确切结果再说。';
  s.responder(async input => {
    input.turn.onDshTurn(checkpoint);
    throw new Error('synthetic DSH connection lost after start');
  });
  const lostId = s.say(firstProcess, 'evt-lost', lostWords);
  await firstProcess.answerNext();
  const lostOperation = operation(lostId);
  const started = s.workspaces.sessionForOperation(lostOperation);
  assert.equal(started.uses.find(use => use.operationId === lostOperation).state, 'unknown');
  assert.deepEqual(started.uses.find(use => use.operationId === lostOperation).dshCheckpoint, checkpoint);

  const restarted = await s.reopen();
  s.advance();
  const words = '刚才说的那个水果是啥颜色？不用开新单。';
  const followId = s.say(restarted, 'evt-follow', words, followThread);
  s.responder(async (input, sessionId) => {
    assert.match(input.prompt, /青苹果/, 'successor keeps verified earlier context of the same secretary');
    assert.match(input.prompt, /"latest":"刚才说的那个水果是啥颜色/);
    assert.doesNotMatch(input.prompt, /上一件先不要重跑/);
    assert.doesNotMatch(input.prompt, /PRIVATE_OTHER_THREAD_7DE7|PRIVATE_OTHER_BINDING_73A/,
      'other chats and bindings are not part of successor input');
    assert.equal(input.turn?.allowDesktop, false);
    const offset = relative(started.cwd, input.workspace);
    assert.ok(isAbsolute(offset) || offset === '..' || offset.startsWith('..' + sep), 'successor scratch is disjoint from predecessor write root');
    return { text:readOnlyAnswer('是青色。只是聊天，没开工单。'), sessionId };
  });
  // The observer may park/reconcile once before answering the new event, but must not
  // require the old receipt to become knowable or launch a second copy of it.
  for (let i = 0; i < 4 && restarted.messageReceipt(followId).replyState !== 'answered'; i++) {
    await restarted.answerNext();
  }
  const newer = restarted.messages(1, followId)[0];
  const receipt = restarted.messageReceipt(followId);
  assert.match(newer.reply, /只答复，不会执行新操作/);
  assert.match(newer.reply, /是青色。只是聊天，没开工单。$/);
  assert.equal(receipt.channel, 'feishu');
  assert.equal(receipt.sourceEventId, 'evt-follow');
  assert.deepEqual(receipt.domainCommands, []);
  assert.deepEqual(receipt.channelDeliveries, [], 'answer text is not a Feishu acceptance receipt');
  assert.deepEqual(s.listTickets(), []);
  assert.equal(s.calls.length, 5);
  assert.ok(s.calls.every(call => call.kind === 'dsh'));
  assert.deepEqual(s.calls.map(call => call.readOnly), [false, false, false, false, true]);
  assert.equal(s.calls.at(-1).sessionId, null, 'unknown native turn is never resumed concurrently');
  assert.notEqual(s.calls.at(-1).workspace, started.cwd, 'fresh read-only context cannot access the old writable mailbox');
  const members = s.storage.db.prepare('SELECT operation_id,scope_key FROM secretary_turn_members WHERE owner_id=? AND message_id=?');
  const original = members.get(owner, lostId);
  assert.equal(original.operation_id, lostOperation);
  const replyRoster = members.get(owner, followId);
  assert.equal(replyRoster.operation_id, 'secretary-readonly:' + followId);
  assert.equal(replyRoster.scope_key === original.scope_key, s.source('evt-lost').thread === followThread,
    'context sharing never changes the exact scope of either receipt');
  const sourceRow = s.storage.db.prepare('SELECT account,binding,thread,event_id FROM pika_message_sources WHERE owner_id=? AND message_id=?');
  assert.deepEqual({...sourceRow.get(owner, followId)}, {account:'ou_fixture_owner', binding:'binding-a', thread:followThread, event_id:'evt-follow'});
  assert.equal(sourceRow.get(owner, lostId).thread, s.source('evt-lost').thread);
  assert.equal(s.workspaces.session(started.sessionRef).employeeId, s.employeeId);
  assert.equal(s.workspaces.sessionForOperation(lostOperation).uses.find(use => use.operationId === lostOperation).state, 'unknown');
  const previous = restarted.messageReceipt(lostId);
  assert.notEqual(previous.replyState, 'answered');

  s.releaseReceipt();
  s.advance();
  for (let i = 0; i < 4 && restarted.messageReceipt(lostId).replyState !== 'answered'; i++) {
    await restarted.reconcileReadOnlyOwnerTurns();
  }
  assert.deepEqual(s.observations.at(-1), { sessionId: started.nativeSessionId, checkpoint });
  const oldReceipt = restarted.messageReceipt(lostId);
  assert.equal(oldReceipt.channel, 'feishu');
  assert.equal(oldReceipt.sourceEventId, 'evt-lost');
  assert.equal(oldReceipt.replyState, 'answered');
  assert.match(restarted.messages(1, lostId)[0].reply, /第一轮的晚到答复/);
  assert.deepEqual(restarted.messageReceipt(followId), receipt);
  assert.equal(restarted.messages(1, followId)[0].reply, newer.reply);
  assert.equal(s.calls.length, 5, 'receipt reconciliation cannot re-execute either event');
  assert.equal(s.say(restarted, 'evt-follow', words, followThread), followId);
  await restarted.answerNext();
  assert.equal(s.calls.length, 5, 'exact delivery replay cannot create another turn');
});

test('Pika v2: the fresh read-only answer never activates the uncertain predecessor mailbox', { timeout: 15_000 }, async t => {
  const s = await system(t);
  const firstProcess = s.secretaryInstance();
  let predecessorTool;
  s.responder(async input => {
    predecessorTool = join(input.workspace, 'perpetua');
    const result = await exec(predecessorTool, ['projects'], { cwd: input.workspace, timeout: 2500 });
    assert.match(result.stdout, /Alpha test workspace/, 'normal active turn has its own working read tool');
    input.turn.onDshTurn(checkpoint);
    throw new Error('synthetic DSH connection lost with the mailbox still known to the old run');
  });
  const old = s.say(firstProcess, 'evt-old-tool', '请先看看项目列表。');
  await firstProcess.answerNext();
  assert.ok(predecessorTool);

  const restarted = await s.reopen();
  s.advance();
  const fresh = s.say(restarted, 'evt-new-tool', '换个话题，先随便聊两句。');
  let oldToolWasDisabled = false, successorWithNoActions = false;
  s.responder(async (input, sessionId) => {
    // Exercise an ordinary, harmless read through the already issued launcher. Its inability
    // to run in the successor proves the app has not reused the previous mailbox identity.
    await assert.rejects(exec(predecessorTool, ['projects'], { cwd: s.calls[0].workspace, timeout: 2500 }),
      error => error.code === 1 || error.code === 'ENOENT');
    oldToolWasDisabled = true;
    await assert.rejects(exec(join(input.workspace, 'perpetua'), ['projects'], { cwd: input.workspace, timeout: 2500 }),
      error => error.code === 1 || error.code === 'ENOENT');
    successorWithNoActions = true;
    return { text:readOnlyAnswer('这次只是一个自然语言回复，不开工单。'), sessionId };
  });
  for (let i = 0; i < 4 && restarted.messageReceipt(fresh).replyState !== 'answered'; i++) {
    await restarted.answerNext();
  }
  assert.match(restarted.messages(1, fresh)[0].reply, /这次只是一个自然语言回复，不开工单。$/);
  assert.ok(oldToolWasDisabled);
  assert.ok(successorWithNoActions);
  assert.deepEqual(restarted.messageReceipt(old).domainCommands, []);
  assert.deepEqual(restarted.messageReceipt(fresh).domainCommands, []);
  assert.deepEqual(s.listTickets(), []);
  assert.equal(s.calls.length, 2);
});

async function localRecoveryDaemon(root, dbPath, { selectedModel = true, readOnlyReply, journal } = {}) {
  const home = join(root, 'fixture-home'), file = join(root, 'fixture-dsh-invocation.json');
  await mkdir(home);
  if (journal) {
    const directory=join(home,'.dsh','sessions','fixture',journal[0].id);
    await mkdir(directory,{recursive:true});
    await writeFile(join(directory,'session.v4.jsonl.zstd'),
      zstdCompressSync(Buffer.from(journal.map(frame=>JSON.stringify(frame)+'\n').join(''))));
  }
  const modelDirectory = join(home, '.dsh', 'profiles', 'desktop');
  await mkdir(modelDirectory, { recursive: true });
  if (selectedModel) {
    await writeFile(join(modelDirectory, 'cordis.patch.yml'), `- id: llm-pi-ai
  config:
    providers:
      fixture-gateway:
        api: openai-completions
        baseURL: http://127.0.0.1:4000/v1
- id: agent-default-model
  config:
    provider: fixture-gateway
    model: fixture-model
`);
  }
  const dsh = join(root, 'dsh-fixture');
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  const fixture = new URL('./fixtures/pika-v2-readonly-dsh.mjs', import.meta.url);
  await writeFile(dsh, '#!' + process.execPath + '\n' + await readFile(fixture, 'utf8'), { mode: 0o700 });
  const token = 'pika-v2-secretary-recovery-fixture';
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const env = { HOME: home, TMPDIR: root, DSH_HOME: join(home, '.dsh'), PATH: '/usr/bin:/bin',
    PERPETUA_EMPLOYEE_DB: dbPath, PERPETUA_AGENT_DSH_BIN: dsh, PERPETUA_AGENT_CLAUDE_BIN: '/usr/bin/false',
    PERPETUA_AGENT_CODEX_BIN: '/usr/bin/false', PERPETUA_NOTIFY: '0', PERPETUA_CONTROL_TOKEN: token,
    QA_DSH_INVOCATION: file,
    ...(readOnlyReply===undefined ? {} : {QA_DSH_READONLY_REPLY:readOnlyReply}) };
  const processHandle = spawn(process.execPath, [cli, 'employee', 'start', '0'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(processHandle, 'exit');
  const lines = createInterface({ input: processHandle.stdout });
  let stderr = '';
  processHandle.stderr.on('data', value => { stderr = (stderr + value).slice(-5000); });
  const stop = async () => {
    if (processHandle.exitCode !== null || processHandle.signalCode !== null) return;
    processHandle.kill('SIGTERM');
    const force = setTimeout(() => processHandle.kill('SIGKILL'), 10_500);
    try { await exited; } finally { clearTimeout(force); }
  };
  let timer, base;
  try {
    const [line] = await Promise.race([
      once(lines, 'line'),
      exited.then(() => { throw new Error('Daemon exited: ' + stderr); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Daemon startup timed out: ' + stderr)), 7000); }),
    ]);
    const info = JSON.parse(line);
    assert.equal(info.kind, 'employee.listening');
    base = 'http://127.0.0.1:' + info.address.port;
  } catch (error) {
    await stop();
    throw error;
  } finally {
    clearTimeout(timer);
  }
  const request = async (path, input) => {
    const response = await fetch(base + path, { signal: AbortSignal.timeout(4000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      ...(input === undefined ? {} : { method: 'POST', body: JSON.stringify(input) }) });
    const json = await response.json();
    assert.equal(response.status, 200, path + ': ' + JSON.stringify(json));
    return json;
  };
  const until = async (label, check) => {
    const deadline = Date.now() + 7000;
    do {
      const found = await check();
      if (found) return found;
      await delay(100);
    } while (Date.now() < deadline);
    assert.fail('Timed out: ' + label + '\n' + stderr);
  };
  return { stop, request, until, invocation: async () => JSON.parse(await readFile(file, 'utf8')) };
}

test('Pika v2 loopback: Web recovery starts the selected DSH subprocess read-only, without attaching the old session', { timeout: 25_000 }, async t => {
  const s = await system(t);
  const primer = s.secretaryInstance();
  s.responder(async input => {
    input.turn.onDshTurn(checkpoint);
    throw new Error('synthetic terminal evidence missing');
  });
  const old = 'qa-old-web-message';
  assert.equal(primer.say('这轮等真实的回执。', old), old);
  await primer.answerNext();
  const recovery = s.workspaces.sessionForOperation(operation(old));
  assert.equal(recovery.uses.find(use => use.operationId === operation(old)).state, 'unknown');
  const server = await s.startDaemon();
  await server.request('/v1/agents/assignments', { role: 'secretary', agent: 'dsh' });
  const message = { messageId: 'qa-new-web-message', text: '那先不管之前的，我们随便聊两句。' };
  const path = '/v1/secretary/messages';
  await server.request(path, message);
  const answer = await server.until('Web answer while old native turn is unknown', async () => {
    const response = await server.request(path + '/' + message.messageId + '/receipt');
    return response.replyState === 'answered' && response;
  });
  const messages = (await server.request(path)).messages;
  assert.match(messages.find(row => row.id === message.messageId).reply, /这是 Web 上后一条消息的独立答复。$/);
  assert.notEqual((await server.request(path + '/' + old + '/receipt')).replyState, 'answered');
  assert.deepEqual(answer.domainCommands, []);
  assert.deepEqual((await server.request('/v1/tickets')).cards, []);
  const invocation = await server.invocation();
  assert.equal(invocation.profile, 'headless');
  assert.equal(invocation.permission, 'read-only');
  assert.equal(invocation.approval, 'never');
  assert.equal(invocation.resumes, false);
  assert.equal(invocation.hasMailbox, false);
  assert.match(invocation.prompt, /那先不管之前的/);
  const offset = relative(recovery.cwd, invocation.cwd);
  assert.ok(isAbsolute(offset) || offset === '..' || offset.startsWith('..' + sep));
  for (const tool of ['tool-bash', 'tool-fs', 'tool-web', 'tool-skill', 'tool-subagent', 'tool-jobs']) {
    assert.ok(invocation.disabledTools.includes(tool), tool + ' is disabled in the generated profile');
  }
});

test('Pika v2: a different chat and a due brief cannot arm the old mailbox while receipt probing is outstanding', { timeout: 18_000 }, async t => {
  const s = await system(t);
  const primer = s.secretaryInstance();
  let oldWorkspace;
  s.responder(async input => {
    oldWorkspace = input.workspace;
    input.turn.onDshTurn(checkpoint);
    throw new Error('synthetic uncertain desktop receipt');
  });
  const lost = s.say(primer, 'evt-different-original', '先看上一件。');
  await primer.answerNext();
  assert.equal(s.workspaces.sessionForOperation(operation(lost)).uses.find(use => use.operationId === operation(lost)).state, 'unknown');

  const restarted = await s.reopen();
  s.advance();
  const whileWaiting = s.say(restarted, 'evt-different-follow', '先聊两句，原来的先放着。');
  s.responder(async (_input, sessionId) => ({ text:readOnlyAnswer('好的，原任务不重跑。'), sessionId }));
  await restarted.answerNext();
  assert.equal(restarted.messageReceipt(whileWaiting).replyState, 'answered');
  const unmatched = s.say(restarted, 'evt-different-chat', '这条来自另一个聊天。', 'lark:oc_another_fixture:om_other_root');
  const brief = s.enqueueBrief();
  const probes = [];
  s.duringProbe(async () => {
    const armed = await access(join(oldWorkspace, '.perpetua', 'active-turn.json')).then(() => true, () => false);
    const code = await exec(join(oldWorkspace, 'perpetua'), ['projects'], { cwd: oldWorkspace, timeout: 2000 })
      .then(() => 0, error => error.code);
    probes.push({ armed, code });
  });

  s.advance();
  await restarted.answerNext();
  assert.notEqual(restarted.messageReceipt(unmatched).replyState, 'answered', 'no same-chat continuation for an unrelated chat');
  assert.ok(probes.length, 'the nonmatching chat reaches an actual outstanding receipt probe');
  const beforeBrief = probes.length;

  s.advance();
  assert.equal(await restarted.writeBrief(), false);
  assert.ok(probes.length > beforeBrief, 'due brief reaches a receipt probe rather than a new model call');
  assert.deepEqual([...restarted.notes([brief])], []);
  for (const item of probes) {
    assert.equal(item.armed, false);
    assert.ok(item.code === 1 || item.code === 'ENOENT', 'old benign read could not attach to the observer');
  }
  assert.equal(s.calls.length, 2, 'only original actor and its read-only same-chat continuation ran');
  assert.deepEqual(s.listTickets(), []);
});

test('Pika v2 loopback: without the selected DSH model, new work stays queued without a substitute call', { timeout: 25_000 }, async t => {
  const s = await system(t);
  const primer = s.secretaryInstance();
  const lost = 'qa-missing-profile-old';
  s.responder(async input => {
    input.turn.onDshTurn(checkpoint);
    throw new Error('synthetic uncertain DSH receipt');
  });
  assert.equal(primer.say('这一轮正在等回执。', lost), lost);
  await primer.answerNext();
  assert.equal(s.workspaces.sessionForOperation(operation(lost)).uses.find(use => use.operationId === operation(lost)).state, 'unknown');

  const server = await s.startDaemon({ selectedModel: false });
  await server.request('/v1/agents/assignments', { role: 'secretary', agent: 'dsh' });
  const path = '/v1/secretary/messages';
  const message = { messageId: 'qa-missing-profile-follow', text: '先说一下旧单进展，再给 Alpha 开一张新的测试工单。' };
  await server.request(path, message);
  await server.until('the old round is held', async () =>
    (await server.request(path + '/' + lost + '/receipt')).replyState === 'needs_reconciliation');
  const receipt=await server.request(path + '/' + message.messageId + '/receipt');
  assert.equal(receipt.replyState,'queued');
  assert.deepEqual(receipt.domainCommands,[]);
  const chat=await server.request(path);
  assert.equal(chat.messages.find(row => row.id === message.messageId).reply,null);
  assert.match(chat.waiting,/新消息仍排在原对话里/);
  const status=await server.request(path,{messageId:'qa-missing-profile-status',text:'/状态'});
  assert.equal(status.receipt.replyState,'answered');
  await assert.rejects(server.invocation(), { code: 'ENOENT' });
  assert.deepEqual((await server.request('/v1/tickets')).cards, []);
});

test('Pika v2 loopback: the selected DSH subprocess defers mixed work without acknowledging or replaying it', { timeout: 25_000 }, async t => {
  const s=await system(t), primer=s.secretaryInstance();
  const lost='qa-mixed-web-old';
  s.responder(async input=>{
    input.turn.onDshTurn(checkpoint);
    throw new Error('synthetic uncertain DSH receipt');
  });
  assert.equal(primer.say('先看旧事项。',lost),lost);
  await primer.answerNext();
  const server=await s.startDaemon({readOnlyReply:'{"kind":"needs_normal_turn"}'});
  await server.request('/v1/agents/assignments',{role:'secretary',agent:'dsh'});
  const path='/v1/secretary/messages';
  const message={messageId:'qa-mixed-web-follow',text:'先给我旧单进展，再给 Alpha 开一张本地测试单。'};
  await server.request(path,message);
  const invocation=await server.until('selected subprocess classified the new Web message',()=>{
    return server.invocation().catch(error=>error.code==='ENOENT'?undefined:Promise.reject(error));
  });
  assert.match(invocation.prompt,/needs_normal_turn/);
  assert.equal(invocation.hasMailbox,false);
  assert.equal(invocation.permission,'read-only');
  await server.until('the classification finished',async ()=>
    !(await server.request(path)).activeReadOnlyMessageIds.length);
  const target=path+'/'+message.messageId+'/receipt';
  const receipt=await server.request(target);
  assert.equal(receipt.replyState,'queued');
  assert.deepEqual(receipt.domainCommands,[]);
  assert.equal((await server.request(path+'/'+lost+'/receipt')).replyState,'needs_reconciliation');
  assert.deepEqual((await server.request('/v1/tickets')).cards,[]);
  assert.equal((await server.request(path,message)).id,message.messageId);
  assert.deepEqual(await server.request(target),receipt);
});

test('Pika v2: a natural follow-up gets the exact accepted old ticket, not unrelated tickets or a revoked old reply', { timeout: 15_000 }, async t => {
  const s = await system(t);
  const secretary = s.secretaryInstance();
  const team = new EmployeeTeam(s.storage.db, owner, s.now);
  assert.equal(team.memories.record({ employeeId: s.employeeId, memoryId: 'qa-will-withdraw', text: 'PRIVATE_OLD_MEMORY_261',
    sourceRef: 'synthetic QA owner instruction', sourceDigest: 'f'.repeat(64), validUntil: s.now() + 120_000 }).status, 'recorded');
  const known = s.say(secretary, 'evt-known-with-private-reply', '我们先聊聊项目。');
  s.responder(async (_input, sessionId) => ({ text: '旧答复提到 PRIVATE_OLD_MEMORY_261。', sessionId }));
  assert.equal(await secretary.answerNext(), true);
  assert.match(secretary.messages(1, known)[0].reply, /PRIVATE_OLD_MEMORY_261/);

  let dispatchOutput;
  const lost = s.say(secretary, 'evt-original-had-ticket', '给 Alpha 开一张本地测试工单。明确用主工作目录。');
  s.responder(async input => {
    input.turn.onDshTurn(checkpoint);
    dispatchOutput = await exec(join(input.workspace, 'perpetua'),
      ['open', 'alpha', '--goal', 'QA owner explicitly approved this engineering ticket', '--new', 'dsh', '--main'],
      { cwd: input.workspace, timeout: 2500 }).then(result => result.stdout, error => error.stderr || String(error));
    throw new Error('synthetic: known dispatch result arrived but the DSH answer was lost');
  });
  s.advance();
  await secretary.answerNext();
  const older = secretary.messageReceipt(lost);
  const ticket = older.domainCommands.find(item => item.commandAccepted === 1)?.ticketKey;
  assert.ok(ticket, 'real generated CLI admitted the earlier work once: ' + dispatchOutput);
  assert.equal(s.workspaces.sessionForOperation(operation(lost)).uses.find(use => use.operationId === operation(lost)).state, 'unknown');
  assert.equal(team.memories.withdraw({ employeeId: s.employeeId, memoryId: 'qa-will-withdraw', expectedVersion: 1 }), true);
  const unrelated = await s.unrelatedTicket();
  assert.equal(unrelated.status, 'queued');

  const restarted = await s.reopen();
  s.advance();
  const newRoot = 'lark:oc_pika_fixture:om_ticket_progress';
  const follow = s.say(restarted, 'evt-ticket-progress', '刚才那件现在到哪一步了？', newRoot);
  let facts;
  s.responder(async (input, sessionId) => {
    facts = JSON.parse(input.prompt.split('\n').at(-1));
    return { text:readOnlyAnswer('工单 ' + facts.confirmedPriorTurnTickets.join('、') + ' 已登记，还没开工。'), sessionId };
  });
  await restarted.answerNext();
  assert.deepEqual(facts.confirmedPriorTurnTickets, [ticket]);
  assert.deepEqual(facts.tickets.map(row => [row.key, row.status]), [[ticket, 'Todo']]);
  assert.doesNotMatch(JSON.stringify(facts), /PRIVATE_OLD_MEMORY_261|QA_UNRELATED_TICKET/);
  assert.match(restarted.messages(1, follow)[0].reply, /已登记，还没开工/);
  assert.deepEqual(restarted.messageReceipt(follow).domainCommands, []);
  assert.deepEqual(s.listTickets().map(row => row.key).sort(), [ticket, unrelated.ticketKey].sort());
  assert.equal(s.calls.length, 3, 'only two original turns and one read-only answer; old workflow stayed accepted but did not run again');
});

test('Pika v2: a live, still-held DSH turn cannot block a scoped natural-language status follow-up', { timeout: 15_000 }, async t => {
  const s = await system(t);
  const secretary = s.secretaryInstance();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const old = s.say(secretary, 'evt-live-original', '给 Alpha 开一张本地测试单，使用主工作目录。');
  let predecessorWorkspace, facts, ticket;
  s.responder(async (input, sessionId) => {
    if (input.turn.allowDesktop !== false) {
      try {
        predecessorWorkspace = input.workspace;
        input.turn.onDshTurn(checkpoint);
        input.turn.onDshAccepted(checkpoint);
        const { stdout } = await exec(join(input.workspace, 'perpetua'),
          ['open', 'alpha', '--goal', 'QA old Work accepted before model reply', '--new', 'dsh', '--main'],
          { cwd: input.workspace, timeout: 2500 });
        ticket = secretary.messageReceipt(old).domainCommands.find(item => item.commandAccepted === 1)?.ticketKey;
        assert.ok(ticket, stdout);
        entered.resolve();
      } catch (error) {
        entered.reject(error);
        throw error;
      }
      await release.promise;
      return { text: '这是原模型独自交回的第一条答复。', sessionId };
    }
    assert.notEqual(input.workspace, predecessorWorkspace);
    await assert.rejects(access(join(input.workspace, 'perpetua')), { code: 'ENOENT' });
    facts = JSON.parse(input.prompt.split('\n').at(-1));
    return { text: JSON.stringify({ kind: 'answer', text: facts.confirmedPriorTurnTickets.join('、') + ' 已登记，尚未开工。' }), sessionId };
  });
  let originalDone = false;
  const original = secretary.answerNext().finally(() => { originalDone = true; });
  try {
    await Promise.race([entered.promise, original.then(() => assert.fail('original model did not stay alive'))]);
    assert.equal(originalDone, false);
    assert.equal(s.workspaces.sessionForOperation(operation(old)).uses.find(use => use.operationId === operation(old)).state, 'launching');
    assert.deepEqual(secretary.chatState().activeMessageIds, [old]);

    const differentBinding = s.say(secretary, 'evt-live-different-binding', '另一绑定的 PRIVATE_ACTIVE_REBIND。',
      'lark:oc_pika_fixture:om_rebound', 'binding-previous');
    const differentChat = s.say(secretary, 'evt-live-different-chat', '另一私聊的 PRIVATE_ACTIVE_OTHER_CHAT。',
      'lark:oc_another_fixture:om_other_chat');
    const follow = s.say(secretary, 'evt-live-follow', '刚才那件现在到哪一步了？',
      'lark:oc_pika_fixture:om_progress');
    assert.equal(await secretary.answerNextLiveReadOnly(), false, 'give a quick ordinary reply a chance before a second model call');
    s.advance();
    // Tick the independent observer while the ordinary model has not returned.
    assert.equal(await secretary.answerNextLiveReadOnly(), true);
    assert.equal(originalDone, false, 'natural-language follow-up must not wait for the first model to stop');
    const message = secretary.messages(1, follow)[0];
    assert.match(message.reply, new RegExp(ticket + ' 已登记，尚未开工。'));
    assert.deepEqual(facts.confirmedPriorTurnTickets, [ticket]);
    assert.deepEqual(facts.tickets.map(card => [card.key, card.status]), [[ticket, 'Todo']]);
    assert.doesNotMatch(JSON.stringify(facts), /PRIVATE_ACTIVE_REBIND|PRIVATE_ACTIVE_OTHER_CHAT/);
    assert.deepEqual(secretary.messageReceipt(follow).domainCommands, []);
    assert.equal(secretary.messageReceipt(follow).sourceEventId, 'evt-live-follow');
    assert.equal(secretary.messageReceipt(differentBinding).replyState, 'queued');
    assert.equal(secretary.messageReceipt(differentChat).replyState, 'queued');
    assert.deepEqual(secretary.chatState().activeMessageIds, [old]);
    assert.equal(secretary.messages(1, old)[0].reply, null);
    assert.equal(s.calls.length, 2);
    const costs = () => s.storage.db.prepare('SELECT role,agent,state FROM department_calls ORDER BY rowid').all()
      .map(row => [row.role,row.agent,row.state]);
    assert.deepEqual(costs(), [['secretary','dsh','held'],['secretary.readonly','dsh','settled']]);

    release.resolve();
    assert.equal(await original, true);
    assert.equal(secretary.messages(1, old)[0].reply, '这是原模型独自交回的第一条答复。');
    assert.equal(secretary.messages(1, follow)[0].reply, message.reply);
    assert.equal(secretary.messageReceipt(old).sourceEventId, 'evt-live-original');
    assert.deepEqual(s.listTickets().map(row => row.key), [ticket]);
    assert.equal(s.calls.length, 2);
    assert.deepEqual(costs(), [['secretary','dsh','settled'],['secretary.readonly','dsh','settled']]);
  } finally {
    release.resolve();
    await original;
  }
});

test('Pika v2: a native session and checkpoint without successful prompt acceptance do not open the live reply lane', { timeout: 12_000 }, async t => {
  const s = await system(t);
  const secretary = s.secretaryInstance();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const old = s.say(secretary, 'evt-no-submit-yet', '这里还没收到 DSH 接收确认。');
  s.responder(async (input, sessionId) => {
    input.turn.onDshTurn(checkpoint);
    entered.resolve();
    await release.promise;
    return { text: '原消息随后有了正常答复。', sessionId };
  });
  const original = secretary.answerNext();
  try {
    await Promise.race([entered.promise, original.then(() => assert.fail('fixture did not gate native acceptance'))]);
    const follow = s.say(secretary, 'evt-no-submit-follow', '那现在进展呢？');
    s.advance();
    assert.equal(await secretary.answerNextLiveReadOnly(), false);
    assert.equal(secretary.messageReceipt(follow).replyState, 'queued');
    assert.equal(secretary.messageReceipt(old).replyState, 'queued');
    assert.equal(s.calls.length, 1, 'checkpoint alone must not spend another model call');
    assert.deepEqual(s.listTickets(), []);
  } finally {
    release.resolve();
    await original;
  }
});

test('Pika v2: finishing the original live turn does not interrupt or rerun a read-only follow-up already in progress', { timeout: 12_000 }, async t => {
  const s = await system(t);
  const secretary = s.secretaryInstance();
  const olderInProvider = Promise.withResolvers(), finishOlder = Promise.withResolvers();
  const newerInProvider = Promise.withResolvers(), finishNewer = Promise.withResolvers();
  const old = s.say(secretary, 'evt-finish-race-old', '先回答我的第一个问题。');
  s.responder(async (input, sessionId) => {
    if (input.turn.allowDesktop !== false) {
      if (input.prompt.includes('[老板说] 这是另一轮私聊。')) {
        assert.doesNotMatch(input.prompt, /SAME_DM_AFTER_READ/);
        return { text: '这条独立私聊不必等。', sessionId };
      }
      input.turn.onDshTurn(checkpoint);
      input.turn.onDshAccepted(checkpoint);
      olderInProvider.resolve();
      await finishOlder.promise;
      return { text: '原会话的第一条答复。', sessionId };
    }
    newerInProvider.resolve();
    await finishNewer.promise;
    return { text: JSON.stringify({ kind: 'answer', text: '后续问题的只读答复。' }), sessionId };
  });
  const older = secretary.answerNext();
  let newer;
  try {
    await Promise.race([olderInProvider.promise, older.then(() => assert.fail('original fixture ended before entering provider'))]);
    const follow = s.say(secretary, 'evt-finish-race-follow', '那第二个问题呢？');
    s.advance();
    newer = secretary.answerNextLiveReadOnly();
    await Promise.race([newerInProvider.promise, newer.then(() => assert.fail('the follow-up did not enter the read-only provider'))]);
    assert.deepEqual(secretary.chatState().activeForegroundMessageIds, [old]);
    assert.deepEqual(secretary.chatState().activeReadOnlyMessageIds, [follow]);
    assert.deepEqual(new Set(secretary.chatState().activeMessageIds), new Set([old, follow]));

    finishOlder.resolve();
    assert.equal(await older, true);
    assert.equal(secretary.messages(1, old)[0].reply, '原会话的第一条答复。');
    assert.deepEqual(secretary.chatState().activeForegroundMessageIds, []);
    assert.deepEqual(secretary.chatState().activeReadOnlyMessageIds, [follow]);
    const later = s.say(secretary, 'evt-finish-race-later', '这条同一私聊稍后再答 SAME_DM_AFTER_READ。',
      'lark:oc_pika_fixture:om_later');
    const shortcut = s.say(secretary, 'evt-finish-race-shortcut', '/状态', 'lark:oc_pika_fixture:om_shortcut');
    assert.equal(secretary.messageReceipt(shortcut).replyState, 'answered', 'a local exact status read is independent');
    assert.equal(await secretary.answerNext(), false, 'no replay or overtaking of an active read-only roster in the same DM');
    assert.equal(secretary.messages(1, follow)[0].reply, null);
    assert.equal(secretary.messageReceipt(later).replyState, 'queued');
    assert.equal(s.calls.length, 2);

    const other = s.say(secretary, 'evt-finish-race-independent', '这是另一轮私聊。', 'lark:oc_another_fixture:om_unrelated');
    assert.equal(await secretary.answerNext(), true);
    assert.equal(secretary.messages(1, other)[0].reply, '这条独立私聊不必等。');
    assert.equal(secretary.messageReceipt(later).replyState, 'queued', 'the same-DM later message still has not overtaken triage');
    assert.deepEqual(secretary.chatState().activeReadOnlyMessageIds, [follow]);

    finishNewer.resolve();
    assert.equal(await newer, true);
    assert.match(secretary.messages(1, follow)[0].reply, /后续问题的只读答复。$/);
    assert.equal(secretary.messages(1, old)[0].reply, '原会话的第一条答复。');
    assert.deepEqual(secretary.chatState().activeMessageIds, []);
    assert.deepEqual(s.listTickets(), []);
    assert.equal(s.calls.length, 3);
  } finally {
    finishOlder.resolve();
    finishNewer.resolve();
    await Promise.allSettled([older, newer]);
  }
});

for (const [mode, classifierReply] of [
  ['explicit deferral', '{"kind":"needs_normal_turn"}'],
  ['malformed output', '我只能先回答现在的进度。'],
]) test('Pika v2: live ' + mode + ' keeps a new write request for the ordinary secretary exactly once', { timeout: 15_000 }, async t => {
  const s = await system(t);
  const secretary = s.secretaryInstance();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const old = s.say(secretary, 'evt-live-defers-original', '请继续回答原来的问题。');
  const followWords = '再给 Alpha 开一张研发单，用主目录写一份本地 QA 报告。';
  const followRoot = 'lark:oc_pika_fixture:om_next_write';
  let normalWriteRuns = 0;
  s.responder(async (input, sessionId) => {
    if (input.turn.allowDesktop === false) {
      const facts = JSON.parse(input.prompt.split('\n').at(-1));
      assert.equal(facts.latest, followWords);
      await assert.rejects(access(join(input.workspace, 'perpetua')), { code: 'ENOENT' });
      return { text: classifierReply, sessionId };
    }
    if (input.prompt.includes('[老板说] ' + followWords)) {
      normalWriteRuns++;
      await exec(join(input.workspace, 'perpetua'),
        ['open', 'alpha', '--goal', 'QA second turn writes one local report', '--new', 'dsh', '--main'],
        { cwd: input.workspace, timeout: 2500 });
      return { text: '我按第二条原始消息开了一张测试工单。', sessionId };
    }
    input.turn.onDshTurn(checkpoint);
    input.turn.onDshAccepted(checkpoint);
    entered.resolve();
    await release.promise;
    return { text: '第一条会话在这里结束。', sessionId };
  });
  const first = secretary.answerNext();
  try {
    await Promise.race([entered.promise, first.then(() => assert.fail('the original run did not stay live'))]);
    const follow = s.say(secretary, 'evt-live-defers-follow', followWords, followRoot);
    s.advance();
    assert.equal(await secretary.answerNextLiveReadOnly(), true);
    let receipt = secretary.messageReceipt(follow);
    assert.equal(receipt.replyState, 'queued', 'read-only inference must not consume a genuine new work request');
    assert.deepEqual(receipt.domainCommands, []);
    assert.equal(secretary.messages(1, follow)[0].reply, null);
    assert.equal(normalWriteRuns, 0);
    assert.deepEqual(s.listTickets(), []);
    assert.equal(await secretary.answerNextLiveReadOnly(), false, 'the same message does not spend another read-only call');
    assert.equal(s.calls.filter(call => call.readOnly).length, 1);

    release.resolve();
    assert.equal(await first, true);
    assert.equal(secretary.messages(1, old)[0].reply, '第一条会话在这里结束。');
    assert.equal(await secretary.answerNext(), true);
    receipt = secretary.messageReceipt(follow);
    assert.equal(receipt.replyState, 'answered');
    assert.equal(receipt.sourceEventId, 'evt-live-defers-follow');
    assert.equal(receipt.channel, 'feishu');
    assert.equal(receipt.domainCommands.length, 1);
    const command = receipt.domainCommands[0];
    assert.equal(command.commandAccepted, 1);
    assert.deepEqual(s.listTickets().map(row => row.key), [command.ticketKey]);
    const roster = s.storage.db.prepare('SELECT operation_id,scope_key FROM secretary_turn_members WHERE owner_id=? AND message_id=?').get(owner, follow);
    assert.equal(roster.operation_id, operation(follow));
    const resolvedSource = s.storage.db.prepare('SELECT thread FROM pika_message_sources WHERE owner_id=? AND message_id=?').get(owner, follow);
    assert.equal(resolvedSource.thread, followRoot);
    assert.match(secretary.messages(1, follow)[0].reply, /按第二条原始消息开了一张测试工单/);
    assert.equal(s.say(secretary, 'evt-live-defers-follow', followWords, followRoot), follow);
    assert.equal(await secretary.answerNext(), false);
    assert.equal(normalWriteRuns, 1);
    assert.deepEqual(secretary.messageReceipt(follow), receipt);
    assert.equal(s.calls.length, 3);
  } finally {
    release.resolve();
    await first;
  }
});

test('Pika v2: persisted provisional live read at a crash point leaves the original new work queued after reopen', { timeout: 16_000 }, async t => {
  const s = await system(t);
  const secretary = s.secretaryInstance();
  const olderInProvider = Promise.withResolvers(), finishOlder = Promise.withResolvers();
  const newerInProvider = Promise.withResolvers(), finishNewer = Promise.withResolvers();
  const old = s.say(secretary, 'evt-crash-live-old', '请等原来的回答。');
  const followWords = '请帮我新开一张研发单，用主目录写测试报告。';
  const followRoot = 'lark:oc_pika_fixture:om_crash_follow';
  s.responder(async (input, sessionId) => {
    if (input.turn.allowDesktop !== false) {
      input.turn.onDshTurn(checkpoint);
      input.turn.onDshAccepted(checkpoint);
      olderInProvider.resolve();
      await finishOlder.promise;
      return { text: '第一轮的晚到答复：原任务并未创建工单。', sessionId };
    }
    newerInProvider.resolve();
    await finishNewer.promise;
    return { text: '{"kind":"needs_normal_turn"}', sessionId };
  });
  const older = secretary.answerNext();
  let newer, follow, crashPoint;
  try {
    await Promise.race([olderInProvider.promise, older.then(() => assert.fail('original fixture ended before entering provider'))]);
    follow = s.say(secretary, 'evt-crash-live-follow', followWords, followRoot);
    s.advance();
    newer = secretary.answerNextLiveReadOnly();
    await Promise.race([newerInProvider.promise, newer.then(() => assert.fail('missing provisional live read'))]);
    assert.equal(secretary.messageReceipt(follow).replyState, 'queued');
    const pending = s.storage.db.prepare('SELECT operation_id FROM secretary_turn_members WHERE owner_id=? AND message_id=?').get(owner, follow);
    assert.equal(pending.operation_id, 'secretary-live-readonly:' + follow);
    // Copy the actual persisted crash point while both providers are held; releasing
    // the original fixture afterwards cannot alter the copy opened by the next instance.
    crashPoint = s.snapshot();
  } finally {
    finishOlder.resolve();
    finishNewer.resolve();
    await Promise.allSettled([older, newer]);
  }
  const restarted = await s.reopen(crashPoint);
  s.responder(async () => assert.fail('repairing the interrupted read-only roster never calls the model'));
  const calls = s.calls.length;
  assert.equal(await restarted.answerNext(), true);
  assert.equal(s.calls.length, calls);
  assert.equal(restarted.messageReceipt(old).replyState, 'queued');
  const receipt = restarted.messageReceipt(follow);
  assert.equal(receipt.replyState, 'queued');
  assert.equal(receipt.sourceEventId, 'evt-crash-live-follow');
  assert.deepEqual(receipt.domainCommands, []);
  assert.equal(restarted.messages(1, follow)[0].reply, null);
  const restored = s.storage.db.prepare('SELECT operation_id FROM secretary_turn_members WHERE owner_id=? AND message_id=?').get(owner, follow);
  assert.equal(restored.operation_id, operation(follow));
  assert.deepEqual(s.listTickets(), []);
});

test('Pika v2: a live-deferral stays ahead in the same Feishu DM after the predecessor detaches', { timeout: 15_000 }, async t => {
  const s = await system(t);
  const secretary = s.secretaryInstance();
  const entered = Promise.withResolvers(), disconnect = Promise.withResolvers();
  const old = s.say(secretary,'evt-transition-old','先把原问题查清楚。');
  const writeWords = '再给 Alpha 开一张工单，写测试报告。';
  s.responder(async (input,sessionId) => {
    if (input.turn.allowDesktop===false) {
      const {latest}=JSON.parse(input.prompt.split('\n').at(-1));
      return {text:latest===writeWords ? '{"kind":"needs_normal_turn"}' : '这不应越过尚未执行的写请求。',sessionId};
    }
    input.turn.onDshTurn(checkpoint);
    input.turn.onDshAccepted(checkpoint);
    entered.resolve();
    await disconnect.promise;
    throw new Error('synthetic DSH disconnect after acceptance');
  });
  const original=secretary.answerNext();
  try {
    await Promise.race([entered.promise,original.then(()=>assert.fail('the original model did not stay live'))]);
    const write=s.say(secretary,'evt-transition-write',writeWords,'lark:oc_pika_fixture:om_transition_write');
    s.advance();
    assert.equal(await secretary.answerNextLiveReadOnly(),true);
    const read=s.say(secretary,'evt-transition-read','这个新工单到哪了？','lark:oc_pika_fixture:om_transition_read');
    disconnect.resolve();
    await original;
    assert.equal(s.workspaces.sessionForOperation(operation(old)).uses.find(use=>use.operationId===operation(old)).state,'unknown');
    s.advance();
    await secretary.answerNext();
    assert.equal(secretary.messageReceipt(write).replyState,'queued');
    assert.equal(secretary.messageReceipt(read).replyState,'queued','next read must not overtake the deferred write');
    assert.equal(s.calls.filter(call=>call.readOnly).length,1);
    assert.deepEqual(s.listTickets(),[]);
    const members=s.storage.db.prepare('SELECT operation_id FROM secretary_turn_members WHERE owner_id=? AND message_id=?');
    assert.equal(members.get(owner,write).operation_id,operation(write));
    assert.equal(members.get(owner,read),undefined,'leave the newer message for its proper turn');
  } finally {
    disconnect.resolve();
    await original;
  }
});

for (const mode of ['new action', 'mixed action and status', 'malformed output', 'throws', 'no output', 'unknown prior cost', 'quota unavailable'])
  test('Pika v2: detached read-only '+mode+' preserves the original request for normal processing', { timeout: 15_000 }, async t => {
    const s=await system(t), primer=s.secretaryInstance();
    const old=s.say(primer,'detached-keep-old','先看看原事项。');
    s.responder(async input=>{
      input.turn.onDshTurn(checkpoint);
      throw new Error('isolated DSH disconnect');
    });
    await primer.answerNext();
    assert.equal(s.workspaces.sessionForOperation(operation(old)).uses.at(-1).state,'unknown');
    const secretary=await s.reopen();
    s.advance();
    if (mode==='unknown prior cost') {
      s.storage.db.prepare("INSERT INTO department_calls VALUES (?,?,NULL,'secretary.readonly','dsh','unknown',?,NULL,?,?)")
        .run('previous-unknown-call',owner,s.now(),s.now(),'2026-12-04');
    }
    if (mode==='quota unavailable') s.quota(()=>{ throw new Error('isolated provider admission unavailable'); });
    const writeWords=(mode==='mixed action and status' ? '先告诉我上一单的进展，再' : '')+'给 Alpha 开一张本地测试工单。';
    const writeRoot='lark:oc_pika_fixture:om_detached_write';
    const write=s.say(secretary,'detached-keep-write',writeWords,writeRoot);
    const laterWords='这个新工单进展怎样？';
    const later=s.say(secretary,'detached-keep-later',laterWords,'lark:oc_pika_fixture:om_after_detached_write');
    let normalWrites=0, normalReads=0;
    s.responder(async (input,sessionId)=>{
      if (input.turn.allowDesktop===false) {
        assert.equal(JSON.parse(input.prompt.split('\n').at(-1)).latest,writeWords);
        assert.match(input.prompt,/needs_normal_turn/);
        await assert.rejects(access(join(input.workspace,'perpetua')),{code:'ENOENT'});
        if (mode==='throws') throw new Error('isolated read-only transport failure');
        if (mode==='no output') return undefined;
        return {text:mode==='malformed output' ? '我只能先回答进展。' : '{"kind":"needs_normal_turn"}',sessionId};
      }
      if (input.prompt.includes('[老板说] '+writeWords)) {
        const original=s.workspaces.sessionForOperation(operation(old)).uses.find(use=>use.operationId===operation(old));
        assert.equal(original.state,'finished');
        normalWrites++;
        await exec(join(input.workspace,'perpetua'),
          ['open','alpha','--goal','QA detached request preserved','--new','dsh','--main'],
          {cwd:input.workspace,timeout:2500});
        return {text:'已登记这次的新工单。',sessionId};
      }
      assert.match(input.prompt,/\[老板说\] 这个新工单进展怎样/);
      assert.equal(normalWrites,1);
      normalReads++;
      return {text:'新工单现在已登记。',sessionId};
    });
    assert.equal(await secretary.answerNext(),true);
    s.quota(undefined);
    assert.equal(secretary.messageReceipt(write).replyState,'queued','read-only triage cannot consume a new action');
    assert.equal(secretary.messages(1,write)[0].reply,null);
    assert.deepEqual(secretary.messageReceipt(write).domainCommands,[]);
    const roster=s.storage.db.prepare('SELECT operation_id FROM secretary_turn_members WHERE owner_id=? AND message_id=?');
    assert.equal(roster.get(owner,write).operation_id,operation(write));
    const status=s.say(secretary,'detached-independent-point','/状态','lark:oc_pika_fixture:om_detached_point');
    assert.equal(secretary.messageReceipt(status).replyState,'answered','explicit local status stays available');
    s.advance();
    await secretary.answerNext();
    assert.equal(secretary.messageReceipt(later).replyState,'queued','no later same-chat message overtakes the write');
    assert.deepEqual(s.listTickets(),[]);
    assert.equal(normalWrites,0);
    const reads=s.calls.filter(call=>call.readOnly);
    assert.equal(reads.length,mode==='unknown prior cost'||mode==='quota unavailable'?0:1);
    if (reads.length) assert.match(reads[0].prompt,/needs_normal_turn/);

    s.releaseReceipt();
    s.advance();
    assert.equal(await secretary.reconcileReadOnlyOwnerTurns(),true);
    assert.equal(secretary.messageReceipt(old).replyState,'answered');
    assert.equal(await secretary.answerNext(),true);
    const receipt=secretary.messageReceipt(write);
    assert.equal(receipt.replyState,'answered');
    assert.equal(receipt.sourceEventId,'detached-keep-write');
    assert.equal(receipt.channel,'feishu');
    assert.equal(receipt.domainCommands.length,1);
    assert.equal(receipt.domainCommands[0].commandAccepted,1);
    assert.deepEqual(s.listTickets().map(row=>row.key),[receipt.domainCommands[0].ticketKey]);
    assert.equal(s.storage.db.prepare('SELECT thread FROM pika_message_sources WHERE owner_id=? AND message_id=?').get(owner,write).thread,writeRoot);
    assert.equal(await secretary.answerNext(),true);
    assert.equal(secretary.messageReceipt(later).replyState,'answered');
    assert.equal(s.say(secretary,'detached-keep-write',writeWords,writeRoot),write);
    assert.equal(await secretary.answerNext(),false);
    assert.equal(normalWrites,1);
    assert.equal(normalReads,1);
    assert.deepEqual(secretary.messageReceipt(write),receipt);
    const calls=s.storage.db.prepare("SELECT state FROM department_calls WHERE role='secretary.readonly'").all();
    assert.equal(calls.length,mode==='quota unavailable'?0:1,'no extra side reservation after the initial call or existing hold');
    if (calls.length) assert.equal(calls[0].state,mode==='throws'||mode==='unknown prior cost'?'unknown':'settled');
  });

test('Pika v2: restart while detached triage is in flight keeps new work queued', { timeout: 15_000 }, async t => {
  const s=await system(t), primer=s.secretaryInstance();
  const old=s.say(primer,'detach-crash-old','先看原事项。');
  s.responder(async input=>{
    input.turn.onDshTurn(checkpoint);
    throw new Error('isolated DSH disconnect');
  });
  await primer.answerNext();
  const secretary=await s.reopen();
  s.advance();
  const write=s.say(secretary,'detach-crash-write','再给 Alpha 开一张本地测试工单。');
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  s.responder(async(input,sessionId)=>{
    assert.equal(input.turn.allowDesktop,false);
    entered.resolve();
    await release.promise;
    return {text:'{"kind":"needs_normal_turn"}',sessionId};
  });
  const side=secretary.answerNext();
  let copy;
  try {
    await Promise.race([entered.promise,side.then(()=>assert.fail('expected an in-flight detached classifier'))]);
    const provisional=s.storage.db.prepare('SELECT operation_id FROM secretary_turn_members WHERE owner_id=? AND message_id=?').get(owner,write);
    assert.equal(provisional.operation_id,'secretary-readonly:'+write);
    copy=s.snapshot();
  } finally {
    release.resolve();
    await side;
  }
  const restarted=await s.reopen(copy);
  s.responder(async()=>assert.fail('recovery of provisional claim must not rerun a model'));
  assert.equal(await restarted.answerNext(),true);
  assert.equal(restarted.messageReceipt(old).replyState,'needs_reconciliation');
  assert.equal(restarted.messageReceipt(write).replyState,'queued');
  assert.equal(restarted.messages(1,write)[0].reply,null);
  assert.deepEqual(restarted.messageReceipt(write).domainCommands,[]);
  assert.equal(s.calls.filter(call=>call.readOnly).length,1);
  const pending=s.storage.db.prepare('SELECT operation_id FROM secretary_turn_members WHERE owner_id=? AND message_id=?').get(owner,write);
  assert.equal(pending.operation_id,operation(write));
  s.advance();
  assert.equal(await restarted.answerNext(),false,'old receipt still fences work');
  assert.equal(s.calls.filter(call=>call.readOnly).length,1);
  assert.deepEqual(s.listTickets(),[]);
});

for (const mode of ['withdrawn memory','expired memory','disabled secretary','changed runtime mapping'])
  test('Pika v2: '+mode+' invalidates an in-flight read-only answer before it is published', { timeout: 15_000 }, async t => {
    const s=await system(t), primer=s.secretaryInstance();
    const marker='QA_SYNTHETIC_WITHDRAWABLE_NOTE';
    const memoryId='test-in-flight-memory';
    const initialTeam=new EmployeeTeam(s.storage.db,owner,s.now);
    assert.equal(initialTeam.memories.record({employeeId:s.employeeId,memoryId,text:marker,
      sourceRef:'isolated recovery fixture',sourceDigest:'e'.repeat(64),validUntil:s.now()+100_000}).status,'recorded');
    s.say(primer,'qa-auth-known','先把刚才的备注读给我。');
    s.responder(async(_input,sessionId)=>({text:marker,sessionId}));
    assert.equal(await primer.answerNext(),true);
    const old=s.say(primer,'qa-auth-old','原来的问题先继续核对。');
    s.responder(async input=>{
      input.turn.onDshTurn(checkpoint);
      throw new Error('isolated DSH detaches');
    });
    await primer.answerNext();
    const secretary=await s.reopen();
    s.advance();
    const follow=s.say(secretary,'qa-auth-follow','刚才那条备注是什么？');
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    s.responder(async(_input,sessionId)=>{
      entered.resolve();
      await release.promise;
      return {text:readOnlyAnswer(marker),sessionId};
    });
    const side=secretary.answerNext();
    try {
      await Promise.race([entered.promise,side.then(()=>assert.fail('read-only answer never started'))]);
      assert.ok(s.calls.at(-1).readOnly);
      assert.match(s.calls.at(-1).prompt,new RegExp(marker),'the already-started read-only prompt contains authorized history');
      const team=new EmployeeTeam(s.storage.db,owner,s.now);
      if (mode==='withdrawn memory') assert.equal(team.memories.withdraw({employeeId:s.employeeId,memoryId,expectedVersion:1}),true);
      if (mode==='expired memory') for (let i=0;i<6;i++) s.advance();
      if (mode==='disabled secretary') assert.equal(team.setRoleDefault({role:'secretary',employeeId:null,enabled:false}),true);
      if (mode==='changed runtime mapping') s.agent({...agent,bin:'different-fixture-dsh'});
      release.resolve();
      assert.equal(await side,true);
      assert.equal(s.workspaces.sessionForOperation(operation(old)).uses.at(-1).state,'unknown');
      assert.equal(secretary.messageReceipt(follow).replyState,'queued');
      assert.equal(secretary.messages(1,follow)[0].reply,null);
      assert.deepEqual(secretary.messageReceipt(follow).channelDeliveries,[]);
      assert.deepEqual(secretary.messageReceipt(follow).domainCommands,[]);
      const pending=s.storage.db.prepare('SELECT operation_id FROM secretary_turn_members WHERE owner_id=? AND message_id=?').get(owner,follow);
      assert.equal(pending.operation_id,operation(follow));
      assert.equal(s.calls.filter(call=>call.readOnly).length,1);
      assert.equal(s.storage.db.prepare("SELECT count(*) AS n FROM department_calls WHERE role='secretary.readonly'").get().n,1);
    } finally {
      release.resolve();
      await side;
    }
  });

for (const crash of [false,true]) test('Pika v2: ordinary turn acknowledges exact accepted ticket without final text'+(crash?' after restart':''), {timeout:15_000}, async t=>{
  const s=await system(t);
  let secretary=s.secretaryInstance();
  const words='给 Alpha 开一张测试工单。明确用主工作目录。';
  const id=s.say(secretary,'ordinary-accepted-no-text',words);
  let ticket;
  s.responder(async input=>{
    const result=await exec(join(input.workspace,'perpetua'),
      ['open','alpha','--goal','QA exact accepted even with no reply','--new','dsh','--main'],
      {cwd:input.workspace,timeout:2500});
    const accepted=secretary.messageReceipt(id).domainCommands.find(row=>row.commandAccepted===1);
    assert.ok(accepted?.ticketKey,result.stdout);
    ticket=accepted.ticketKey;
    if (crash) s.storage.db.exec(`CREATE TRIGGER qa_reply_crash BEFORE UPDATE OF reply ON secretary_messages
      WHEN NEW.id='${id}' BEGIN SELECT RAISE(ABORT,'synthetic crash before publishing reply'); END`);
    return undefined;
  });
  if (crash) {
    await assert.rejects(secretary.answerNext(),/synthetic crash before publishing reply/);
    assert.equal(secretary.messageReceipt(id).replyState,'queued');
    s.storage.db.exec('DROP TRIGGER qa_reply_crash');
    secretary=await s.reopen();
    s.responder(()=>assert.fail('a persisted terminal native receipt must not relaunch the ordinary model'));
    s.advance();
  }
  assert.equal(await secretary.answerNext(),true);
  const receipt=secretary.messageReceipt(id);
  assert.equal(receipt.replyState,'answered');
  assert.match(secretary.messages(1,id)[0].reply,new RegExp(ticket+' 已登记'));
  assert.doesNotMatch(secretary.messages(1,id)[0].reply,/已经开工|已经完成/);
  const accepted=s.listTickets().filter(row=>row.key===ticket);
  assert.equal(accepted.length,1);
  assert.equal(s.say(secretary,'ordinary-accepted-no-text',words),id);
  assert.equal(await secretary.answerNext(),false);
  assert.deepEqual(secretary.messageReceipt(id),receipt);
  assert.equal(s.calls.length,1);
});

test('Pika v2: ordinary receipt fallback neither borrows an unrelated operation nor acts before native terminal evidence', {timeout:15_000}, async t=>{
  const s=await system(t);
  let secretary=s.secretaryInstance();
  const orphan=await s.unrelatedTicket();
  const wrong=s.say(secretary,'ordinary-wrong-operation','给 Alpha 开一张新的测试工单。');
  s.storage.db.prepare(`INSERT INTO secretary_tool_receipts(owner_id,operation_id,message_id,request_digest,state,response,created_at,completed_at)
    VALUES (?,?,?,?,'completed',?,?,?)`).run(owner,'external-qa-ticket',wrong,'0'.repeat(64),
    JSON.stringify({ok:true,domainKind:'engineering',domainRef:orphan.reportId,ticketKey:orphan.ticketKey}),s.now(),s.now());
  s.responder(async()=>undefined);
  assert.equal(await secretary.answerNext(),true);
  assert.equal(secretary.messageReceipt(wrong).replyState,'failed');
  assert.doesNotMatch(secretary.messages(1,wrong)[0].reply,new RegExp(orphan.ticketKey+' 已登记'));
  const uncertain=s.say(secretary,'ordinary-accepted-uncertain','给 Alpha 开一张测试工单。用主工作目录。');
  s.responder(async input=>{
    input.turn.onDshTurn(checkpoint);
    await exec(join(input.workspace,'perpetua'),
      ['open','alpha','--goal','QA acceptance before unknown receipt','--new','dsh','--main'],
      {cwd:input.workspace,timeout:2500});
    throw new Error('isolated uncertain native end after acceptance');
  });
  const result=await secretary.answerNext();
  assert.equal(result,false);
  assert.equal(secretary.messageReceipt(uncertain).replyState,'queued');
  assert.equal(secretary.messageReceipt(uncertain).domainCommands[0].commandAccepted,1);
  assert.equal(s.workspaces.sessionForOperation(operation(uncertain)).uses.find(row=>row.operationId===operation(uncertain)).state,'unknown');
  assert.equal(secretary.messages(1,uncertain)[0].reply,null);
  secretary=await s.reopen();
  s.advance();
  assert.equal(await secretary.answerNext(),false);
  assert.equal(secretary.messageReceipt(uncertain).replyState,'queued');
  assert.equal(s.calls.length,2);
});

test('Pika v2: a lost reply still reports the exact accepted ticket after it was reopened', {timeout:15_000}, async t=>{
  const s=await system(t);
  const secretary=s.secretaryInstance();
  const db=s.storage.db;
  // Keep the started intake receipt as it was before the tool recorded completion, to replay a crash between the two.
  db.exec(`CREATE TEMP TABLE qa_started (operation_id TEXT PRIMARY KEY, response TEXT);
    CREATE TEMP TRIGGER qa_keep_started BEFORE UPDATE OF state ON main.secretary_tool_receipts WHEN OLD.state='started'
    BEGIN INSERT OR IGNORE INTO qa_started VALUES (OLD.operation_id,OLD.response); END;`);
  const id=s.say(secretary,'ordinary-reopened','给 Alpha 开一张测试工单。用主工作目录。');
  s.responder(async (input,nativeSessionId)=>{
    await exec(join(input.workspace,'perpetua'),
      ['open','alpha','--goal','QA accepted then reopened','--new','dsh','--main'],
      {cwd:input.workspace,timeout:2500});
    const saved=db.prepare('SELECT operation_id,response FROM qa_started').get();
    assert.ok(saved,'the engineering intake was registered as started first');
    db.prepare("UPDATE secretary_tool_receipts SET state='started',response=?,completed_at=NULL WHERE owner_id=? AND operation_id=?")
      .run(saved.response,owner,saved.operation_id);
    // Approval, requeue or reopen rewrites the ticket's project_version; the frozen request digest does not change.
    db.prepare('UPDATE engineering_delivery SET project_version=project_version+7 WHERE owner_id=? AND operation_id=?')
      .run(owner,saved.operation_id);
    return {text:'',sessionId:nativeSessionId};
  });
  assert.equal(await secretary.answerNext(),true);
  const ticket=db.prepare("SELECT key FROM tickets WHERE owner_id=? AND record_kind='engineering'").get(owner).key;
  const [message]=secretary.messages(1,id);
  assert.equal(message.state,'answered');
  assert.match(message.reply,new RegExp('工单 '+ticket+' 已登记'));
});

test('Pika v2: a silent turn after a refused command tells the owner what the system replied', {timeout:15_000}, async t=>{
  const s=await system(t);
  const secretary=s.secretaryInstance();
  const id=s.say(secretary,'ordinary-refused','安排 WW-00099 独立审稿。');
  s.responder(async (input,nativeSessionId)=>{
    await exec(join(input.workspace,'perpetua'),['review-draft','draft-missing-qa'],{cwd:input.workspace,timeout:2500}).catch(()=>undefined);
    return {text:'',sessionId:nativeSessionId};
  });
  assert.equal(await secretary.answerNext(),true);
  const receipts=s.storage.db.prepare("SELECT response FROM secretary_tool_receipts WHERE message_id=?").all(id);
  assert.ok(receipts.some(row=>JSON.parse(row.response).ok===false),'the command was refused by the department');
  const [message]=secretary.messages(1,id);
  assert.match(message.reply,/办理时系统回复：/);
  assert.match(message.reply,/这轮没有重跑/);
});

test('Pika v2 loopback: a restarted daemon verifies a V4 refusal and replies to the original Web message once',
  {timeout:25_000},async t=>{
  const id='session-98765432-1234-1234-abcd-1234567890ab', messageId='qa-capacity';
  const s=await system(t,{firstNative:id}),first=s.secretaryInstance();
  s.responder(async(_,sessionId)=>({text:'Prior reply.',sessionId}));
  first.say('Prior question.','primer');
  assert.equal(await first.answerNext(),true);
  let submitted;
  s.responder(async input=>{
    submitted=input.prompt+'\n\n[Perpetua 本轮回执标识：fixture]';
    input.turn.onDshTurn({afterSeq:20,promptDigest:createHash('sha256').update(submitted).digest('hex')});
    throw new Error('lost desktop response');
  });
  const message={messageId,text:'Continue the same conversation.'};
  first.say(message.text,messageId);
  assert.equal(await first.answerNext(),false);
  const step={turn:101,step:1};
  const journal=[
    {type:'session',version:4,id},
    {seq:21,type:'turn/start',data:{turn:101}},
    {seq:22,type:'step/start',data:step},
    {seq:23,type:'user/message',data:{role:'user',content:[{type:'text',text:submitted}]}},
    {seq:24,type:'assistant/attempt',data:{...step,stream:[
      {chunk:{type:'usage',usage:{totalTokens:0}}},{chunk:{type:'finish',reason:{kind:'error'}}}]}},
    {seq:25,type:'step/end',data:step},
    {seq:26,type:'turn/end',data:{turn:101,reason:{kind:'error',error:{
      message:'sun API error (400): {"code":"session_turn_limit_exceeded"}'}}}},
  ];
  const server=await s.startDaemon({journal,readOnlyReply:'Verified successor.'});
  const path='/v1/secretary/messages';
  await server.until('renewal from V4 journal',async()=>{
    const receipt=await server.request(path+'/'+messageId+'/receipt');
    assert.notEqual(receipt.replyState,'failed',JSON.stringify((await server.request(path)).messages));
    return receipt.replyState==='answered';
  });
  assert.equal((await server.request(path,message)).receipt.replyState,'answered');
  const rows=(await server.request(path)).messages.filter(row=>row.id===messageId);
  assert.equal(rows.length,1);
  assert.equal(rows[0].reply,'Verified successor.');
  const invocation=await server.invocation();
  assert.equal(invocation.resumes,false);
  assert.match(invocation.prompt,/Prior reply/);
  assert.match(invocation.prompt,/Continue the same conversation/);
  assert.deepEqual((await server.request('/v1/tickets')).cards,[]);
});

test('Pika v2: a disconnected successor keeps the original roster for read-only follow-up and late proof',
  {timeout:15_000},async t=>{
  let oldId,late;
  const s=await system(t,{observe:async id=>id===oldId ? {state:'idle',turnLimit:'before_work'} : late});
  const first=s.secretaryInstance();
  s.responder(async(_,sessionId)=>({text:'Prior context.',sessionId}));
  s.say(first,'evt-old','Same thread history.');
  await first.answerNext();
  oldId=s.calls[0].nativeSessionId;
  s.say(first,'evt-foreign','UNRELATED_BINDING',undefined,'previous');
  await first.answerNext();
  s.responder(async(input,sessionId)=>{
    input.turn.onDshTurn(checkpoint);
    if (sessionId!==oldId) throw new Error('lost successor');
  });
  const original=s.say(first,'evt-limit','Continue the same conversation.');
  assert.equal(await first.answerNext(),false);
  assert.equal(s.calls.length,4);
  const fresh=s.calls.at(-1);
  assert.equal(fresh.sessionId,null);
  assert.match(fresh.prompt,/Same thread history/);
  assert.doesNotMatch(fresh.prompt,/UNRELATED_BINDING/);
  const resumed=await s.reopen();
  s.responder(async(_,sessionId)=>({text:readOnlyAnswer('Read only.'),sessionId}));
  const next=s.say(resumed,'evt-follow','Just a question.');
  await resumed.answerNext();
  assert.equal(resumed.messageReceipt(original).replyState,'needs_reconciliation');
  assert.equal(resumed.messageReceipt(next).replyState,'answered');
  assert.equal(s.calls.at(-1).readOnly,true);
  late={state:'completed',text:'Late successor reply.'};
  assert.equal(await resumed.reconcileReadOnlyOwnerTurns(),true);
  assert.equal(s.observations.at(-1).sessionId,fresh.nativeSessionId);
  assert.equal(resumed.messages(1,original)[0].reply,'Late successor reply.');
  assert.equal(s.calls.length,5);
  s.responder(async(_,sessionId)=>({text:'Done.',sessionId}));
  s.say(resumed,'evt-final','Next message.');
  assert.equal(await resumed.answerNext(),true);
  assert.match(s.calls.at(-1).prompt,/Late successor reply/);
});

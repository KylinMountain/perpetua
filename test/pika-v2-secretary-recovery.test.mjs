import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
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

async function system(t) {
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
  async function reopen() {
    storage.close();
    storage = await Storage.open(dbPath);
    governance = new Governance(storage, { now });
    refreshStorageDependents();
    return secretaryInstance();
  }
  let firstSettled = false;
  const calls = [], observations = [];
  let respond, duringProbe;
  function recordTurn(input, readOnly) {
    const nativeSessionId = input.sessionId ?? 'pika-fixture-dsh-' + (calls.length + 1);
    calls.push({ sessionId: input.sessionId, nativeSessionId, workspace: input.workspace,
      kind: input.agent.kind, prompt: input.prompt, readOnly });
    input.turn?.onNative?.({ backend: 'dsh', cwd: input.workspace, nativeSessionId, capabilities });
    return respond(input, nativeSessionId);
  }
  function secretaryInstance() {
    return new SecretaryAgent(storage.db, governance, owner, { workspace, now, workspaces, delivery, dispatch: request => delivery.dispatch(request),
      agent: () => agent, notify: async () => {},
      // Both adapters are explicit fixture ports; nothing reads an actual user's DSH history.
      observeDshTurn: async (sessionId, exact) => {
        observations.push({ sessionId, checkpoint: exact });
        await duringProbe?.();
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
    responder: impl => { respond = impl; },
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
    return { text: '是青色。只是聊天，没开工单。', sessionId };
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
    return { text: '这次只是一个自然语言回复，不开工单。', sessionId };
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

async function localRecoveryDaemon(root, dbPath, { selectedModel = true } = {}) {
  const home = join(root, 'fixture-home'), file = join(root, 'fixture-dsh-invocation.json');
  await mkdir(home);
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
    QA_DSH_INVOCATION: file };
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
  s.responder(async (_input, sessionId) => ({ text: '好的，原任务不重跑。', sessionId }));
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

test('Pika v2 loopback: without a verified selected Desktop model the old DSH turn stays unknown, with no substitute model call', { timeout: 25_000 }, async t => {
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
  const message = { messageId: 'qa-missing-profile-follow', text: '那换个话题吧。' };
  await server.request(path, message);
  await server.until('honest configuration fallback', async () =>
    (await server.request(path + '/' + message.messageId + '/receipt')).replyState === 'answered');
  assert.match((await server.request(path)).messages.find(row => row.id === message.messageId).reply,
    /当前选用的 DSH 模型无法在只读模式启动，没有改用别的模型/);
  assert.notEqual((await server.request(path + '/' + lost + '/receipt')).replyState, 'answered');
  await assert.rejects(server.invocation(), { code: 'ENOENT' });
  assert.deepEqual((await server.request('/v1/tickets')).cards, []);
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
    return { text: '工单 ' + facts.confirmedPriorTurnTickets.join('、') + ' 已登记，还没开工。', sessionId };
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

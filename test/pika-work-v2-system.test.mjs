import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const fixture = new URL('./fixtures/pika-work-v2-scripted-claude.mjs', import.meta.url);
const replayDshFixture = new URL('./fixtures/pika-workflow-replay-dsh.mjs', import.meta.url);
const macArchiveCase = new URL('./fixtures/workflow-replay/mac-web-archive-selection-incomplete-writer.json', import.meta.url);
const token = 'pika-work-v2-isolated-loopback-only';

async function system(t, options = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'perpetua-work-v2-'));
  const home = join(root, 'home');
  await mkdir(home);
  await copyFile(new URL('./fixtures/writer-destination.mjs',import.meta.url),join(root,'writer-destination.mjs'));
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  const binary = join(root, 'scripted-claude');
  const agent=await readFile(fixture,'utf8');
  const version=options.oldReviewCli?'2.1.247':'2.1.300';
  const wrapper=`if(process.env.PERPETUA_REVIEW_CLAUDE_API_KEY) process.exit(9);
  if(process.argv.includes('--version')) {
    if(process.env.ANTHROPIC_API_KEY||process.env.PERPETUA_REVIEW_CLAUDE_API_KEY) process.exit(8);
    console.log('${version} (Claude Code)');process.exit(0);
  }\n`;
  await writeFile(binary,'#!'+process.execPath+'\n'+wrapper+agent.replace('process.env.QA_WORK_V2_ROOT',JSON.stringify(root)),{mode:0o700});
  let replayDsh;
  if (options.replay) {
    replayDsh=join(root,'scripted-dsh');
    await writeFile(replayDsh,'#!'+process.execPath+'\n'+await readFile(replayDshFixture,'utf8'),{mode:0o700});
    // Only aliases, sanitized text, observed markers and public URLs. No
    // customer directory, real identity, credential or live target is mounted.
    await writeFile(join(root,'workflow-replay.json'),JSON.stringify(options.replay),{mode:0o600});
  }
  // Whitelisted environment: no live model, Feishu or WeChat credentials and no existing Owner DB.
  const env = { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: root, DSH_HOME: join(home, '.dsh'), QA_WORK_V2_ROOT: root,
    PERPETUA_EMPLOYEE_DB: join(root, 'data', 'employee.sqlite'), PERPETUA_NOTIFY: '0',
    PERPETUA_AGENT_CLAUDE_BIN: binary, PERPETUA_AGENT_DSH_BIN: replayDsh ?? '/usr/bin/false',
    PERPETUA_AGENT_CODEX_BIN: '/usr/bin/false', PERPETUA_CONTROL_TOKEN: token, PERPETUA_LOCAL_SLOTS: String(options.slots ?? 1),
    ...(options.replay?{}:{
      ANTHROPIC_API_KEY:'mock-ambient-credential-never-authorized',
      PERPETUA_REVIEW_CLAUDE_API_KEY:'mock-only-test-review-key',
      ...(options.reviewConsent===false?{}:{PERPETUA_REVIEW_CLAUDE_ALLOW_PAID:'1'}),
    }),
    ...(options.noFallback ? { PERPETUA_WORK_RESCAN_MS: '0' } : options.replay ? { PERPETUA_WORK_RESCAN_MS: '250' } : {}) };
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

async function requestOwnerReview(s, title) {
  const d = await s.until('the completed manuscript is handed to the Owner',async()=>{
    const {drafts}=await s.request('/v1/operations');
    const draft=title?drafts.find(item=>item.detail===title || item.title===title):drafts[0];
    if (!draft) return;
    const life=await s.request('/v1/operations/drafts/'+draft.directiveId+'/lifecycle');
    return life.job?.reason==='owner_draft_ready' && !life.review && draft;
  });
  assert.equal(d.status,'in_review');
  const result=await s.request('/v1/operations/review',{draftId:d.directiveId,operationId:'qa-independent-'+d.directiveId});
  assert.equal(result.status,'queued');
  return d;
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
  await requestOwnerReview(s);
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
  assert.deepEqual(messages[0].delegationResult,admitted.delegation.result);
  assert.equal(messages[0].delegationPending,undefined);
  for (const key of keys) assert.ok(messages[0].delegationResult.text.includes(key));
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


test('Pika v2 Secretary: a persisted future delegation check wakes the real daemon with fallback scans disabled', { timeout: 30_000 }, async t => {
  const s=await system(t,{noFallback:true});
  await project(s,'qa-command-a');
  await project(s,'qa-command-b');
  for (const role of ['secretary','engineering']) await s.request('/v1/agents/assignments',{role,agent:'claude'});
  await s.stop();
  const db=new DatabaseSync(join(s.root,'data','employee.sqlite'));
  // Freeze the durable retry time after registration to check the production
  // wake path at a short deadline. No fake socket/observer or live provider.
  db.exec(`CREATE TRIGGER fixture_delegation_backoff AFTER INSERT ON pika_delegation_commands
    BEGIN UPDATE pika_delegation_commands SET next_check_at=NEW.next_check_at+2800
      WHERE owner_id=NEW.owner_id AND operation_id=NEW.operation_id; END`);
  db.close();
  await s.start();
  const messageId='qa-durable-delegation-clock';
  const receipt='/v1/secretary/messages/'+messageId+'/receipt';
  await s.request('/v1/secretary/messages',{messageId,text:'帮我分别跟进这两件研发事，A 和 B 各生成一个标记。'});
  await s.until('bundle is recorded but not open yet',async()=>{
    const data=await s.request(receipt);
    return data.delegation?.commands.every(item=>item.state!=='accepted') && data;
  });
  await delay(300);
  assert.equal((await s.request(receipt)).delegation.result,undefined);
  assert.deepEqual((await s.request('/v1/tickets')).cards,[]);
  // From here no external wake or write is allowed to advance the waiting rows.
  const completed=await s.until('durable retry timestamp, independent of generic rescan',async()=>{
    const data=await s.request(receipt);
    return data.delegation?.result && data;
  },6500);
  assert.equal(completed.domainCommands.length,2);
  const keys=completed.domainCommands.map(item=>item.ticketKey);
  assert.equal(new Set(keys).size,2);
  for (const key of keys) assert.ok(completed.delegation.result.text.includes(key));
  await s.gate('ALPHA');
  await s.gate('BETA');
  await s.until('both worker fixtures finish',async()=> (await s.trace()).includes('engineering:BETA:end'));
});

test('Pika v2 Workbench: a committed Lab ticket crosses to a unique independently reviewed Ops draft', { timeout: 40_000 }, async t => {
  const s = await system(t, { noFallback: true });
  await project(s, 'qa-work-v2-lab', 'lab');
  await project(s, 'qa-work-v2-ops', 'operations');
  for (const role of ['secretary','operations.writer','operations.reviewer','lab'])
    await s.request('/v1/agents/assignments', { role, agent:'claude' });
  const messages = '/v1/secretary/messages';
  await s.request(messages, { messageId:'qa-captured-handoff', text:'/记想法 把本地可重现结论保存起来' });
  const [{ id }] = (await s.request('/v1/lab')).ideas;
  assert.deepEqual(await s.trace(), [], 'recording an idea is not permission to execute it');
  await s.request(messages, { messageId:'qa-start-handoff',
    text:'/研究 qa-work-v2-lab ' + id + ' 1 1 | Pika QA 本地研究 | 留下结论和边界' });
  const lab = await s.until('Lab committed assessed report', async () => {
    const detail = await s.request('/v1/lab/ideas/' + id);
    return detail.reports?.[0]?.digest && detail;
  });
  const [labTicket] = (await s.request('/v1/tickets')).cards.filter(row => row.recordKind === 'exploration');
  assert.ok(labTicket?.key);
  await s.request(messages,{ messageId:'qa-research-followup',text:'今天先核对这次研究有没有登记。' });
  await s.until('prior secretary turn ends before resuming to hand off', async () =>
    (await s.request(messages + '/qa-research-followup/receipt')).replyState === 'answered');
  const text = '把实验室这份报告写成公众号：' + labTicket.key;
  const message = { messageId:'qa-ops-from-lab', text };
  await s.request(messages,message);
  await requestOwnerReview(s);
  const draft = await s.until('the same report entered a fully reviewed manuscript', async () => {
    const d = (await s.request('/v1/operations')).drafts[0];
    if (!d) return;
    const life = await s.request('/v1/operations/drafts/' + d.directiveId + '/lifecycle');
    return life.review?.state === 'passed' && life.publication?.phase === 'awaiting_upload_approval' && d;
  });
  const saved = JSON.parse(await readFile(join(draft.directory,'sources','lab-' + labTicket.key + '.json'),'utf8'));
  assert.equal(saved.digest,lab.reports[0].digest);
  assert.equal(saved.body.summary,lab.reports[0].body.summary);
  assert.match(await readFile(join(draft.directory,'final.wx.html'),'utf8'),/PikaQA_TRUNCATED_LAYOUT_MARKER/,
    'render material is still on disk for publication tooling');
  const receiptPath = messages + '/' + message.messageId + '/receipt';
  const firstReceipt = await s.until('original secretary acknowledgement', async () => {
    const receipt = await s.request(receiptPath);
    assert.notEqual(receipt.replyState,'failed',JSON.stringify(receipt));
    return receipt.replyState === 'answered' && receipt;
  });
  await s.request(messages,message);
  await s.stop();
  await s.start();
  await s.request(messages,message);
  assert.deepEqual(await s.request(receiptPath),firstReceipt);
  assert.equal((await s.request('/v1/operations')).drafts.length,1);
  assert.deepEqual(await s.trace(),['research:completed','secretary:handoff-request','write:completed','review:completed']);
  const path = '/v1/operations/drafts/' + draft.directiveId;
  assert.equal((await s.request(path + '/lifecycle')).publication.publicArticle,null);
});

test('Pika v2 Workbench: selecting DSH leaves a written draft waiting when the review capability is unverified', { timeout: 30_000 }, async t => {
  const s = await system(t, { noFallback: true });
  await project(s, 'qa-work-v2-ops', 'operations');
  for (const role of ['secretary','operations.writer'])
    await s.request('/v1/agents/assignments', { role, agent:'claude' });
  await s.request('/v1/agents/assignments',{ role:'operations.reviewer',agent:'dsh' });
  await s.request('/v1/secretary/messages', { messageId:'qa-unscoped-review',
    text:'把这次亲身经验整理成一篇文章，只用我给的文字。' });
  await requestOwnerReview(s);
  const waiting = await s.until('review waits without invoking an unsuitable tool',async () => {
    const [draft] = (await s.request('/v1/operations')).drafts;
    if (!draft) return;
    const life = await s.request('/v1/operations/drafts/' + draft.directiveId + '/lifecycle');
    return life.review?.state === 'waiting' && life;
  });
  assert.equal(waiting.job.stage,'review');
  assert.equal(waiting.job.state,'waiting');
  assert.match(waiting.job.reason,/没有找到可启动的 DSH|不能原样用于审稿/);
  assert.equal(waiting.review.agent,'dsh');
  assert.equal(waiting.review.finishedAt,null);
  assert.equal(waiting.publication?.publicArticle,null);
  assert.deepEqual(await s.trace(),['secretary:write-request','write:completed']);
});

test('Pika v2 daemon: a held review does not block a different editorial project or open a second writer in the same one', { timeout:40_000 },async t=>{
  const s=await system(t,{slots:2,noFallback:true});
  await project(s,'qa-editorial-a','operations');
  await project(s,'qa-editorial-b','operations');
  for (const role of ['secretary','operations.writer','operations.reviewer'])
    await s.request('/v1/agents/assignments',{role,agent:'claude'});
  const send=(part)=>s.request('/v1/secretary/messages',{messageId:'editorial-fixture-'+part,text:'记录实际体验 '+part});
  await send('QA-A');
  await requestOwnerReview(s,'QA-A');
  await s.until('native fixture starts review A',async()=> (await s.trace()).includes('review:QA-A:start'));
  await send('QA-C');
  await s.until('same-root C is durably queued',async()=> (await s.request('/v1/operations')).drafts.length===2);
  await send('QA-B');
  await s.until('independent B is written with A still held',async()=> (await s.trace()).includes('write:QA-B:completed'));
  const held=await s.trace();
  assert.equal(held.includes('review:QA-A:completed'),false);
  assert.equal(held.includes('write:QA-C:completed'),false);
  await s.gate('review-QA-A');
  await requestOwnerReview(s,'QA-B');
  await requestOwnerReview(s,'QA-C');
  await s.until('same project C proceeds only after A releases',async()=> {
    const trace=await s.trace();
    return trace.includes('review:QA-C:completed')&&trace.includes('review:QA-B:completed');
  });
  const done=await s.trace();
  for (const part of ['QA-A','QA-B','QA-C']) {
    assert.equal(done.filter(x=>x==='write:'+part+':completed').length,1);
    assert.equal(done.filter(x=>x==='review:'+part+':completed').length,1);
  }
});

for (const {options,reason} of [
  {options:{reviewConsent:false},reason:'review_paid_auth_not_configured'},
  {options:{oldReviewCli:true},reason:'review_cli_unsupported'},
]) test('Pika v2: unavailable paid reviewer does not invoke a model or reserve local review quota: '+reason,{timeout:30_000},async t=>{
  const s=await system(t,options);
  await project(s,'qa-work-v2-ops','operations');
  for (const role of ['secretary','operations.writer','operations.reviewer'])
    await s.request('/v1/agents/assignments',{role,agent:'claude'});
  await s.request('/v1/secretary/messages',{messageId:'review-auth-negative',text:'把这次亲身经验整理成一篇文章。'});
  await requestOwnerReview(s);
  const view=await s.until(reason,async()=>{
    const data=await s.request('/v1/operations');
    return data.contentReviews.some(r=>r.state==='waiting'&&r.result?.reason===reason)&&data;
  });
  assert.equal(view.calls.filter(call=>call.role==='operations.reviewer').length,0);
  assert.ok(view.publications.every(item=>item.state==='held'));
  assert.ok((await s.trace()).includes('write:completed'));
  assert.equal((await s.trace()).includes('review:completed'),false);
});

test('Mac Web observation replay: archive → shown source → same draft and bounded no-delivery recovery', { timeout: 45_000 }, async t => {
  const observedCase=JSON.parse(await readFile(macArchiveCase,'utf8'));
  assert.equal(observedCase.provenance.kind,'sanitized actual Mac Web observation');
  const {inputs,observed}=observedCase;
  const selection=inputs[1];
  // Exact list question; the write instruction is a marked translation of
  // the captured summary, not the private original user/model transcript.
  const replayText='写刚才素材清单第 '+selection.selectedRowOneBased+' 条公众号稿《'+selection.title+'》。可以查这一条公开资料；不要推送或发布。';
  const replay={...observedCase,inputs:[inputs[0],{...selection,replayText},...inputs.slice(2)]};
  const s=await system(t,{replay});
  await project(s,'qa-replay-ops','operations');
  for (const [role,agent] of [['secretary','claude'],['operations.writer','dsh'],['operations.reviewer','claude']])
    await s.request('/v1/agents/assignments',{role,agent});

  // Only the selected source is observed. Other list rows and their older,
  // already archived dates are synthetic, never copied from the user's shelf.
  const signals=Array.from({length:observed.archive.materialCount},(_,index)=>{
    const selected=index+1===selection.selectedRowOneBased;
    return {source:'mac-replay',externalId:'archive-row-'+(index+1),action:'share',
      title:selected?selection.title:'Synthetic archive row '+(index+1),
      url:selected?selection.publicSourceUrl:'https://example.invalid/archive-placeholder-'+(index+1),
      occurredAt:Date.now()-3*86_400_000};
  }).reverse();
  assert.equal((await s.request('/v1/reading-signals',{signals})).received,observed.archive.materialCount);
  const messages='/v1/secretary/messages';
  const receiptPath=id=>messages+'/'+id+'/receipt';
  const work=async()=>(await s.request('/v1/tickets')).cards.filter(card=>card.recordKind==='draft');
  const archive={messageId:inputs[0].id,text:inputs[0].text};
  await s.request(messages,archive,{status:observed.archive.ingressHttp});
  const shown=await s.until('archive displayed',async()=>{
    const reply=(await s.request(messages)).messages.find(item=>item.id===archive.messageId);
    return reply?.state==='answered' && reply;
  });
  assert.match(shown.reply,/素材清单 M-/);
  const rows=Array.from(shown.reply.matchAll(/^(\d+)\. .+（(s\d+)）\n(https?:\/\/[^\n]+)$/gm));
  assert.equal(rows.length,observed.archive.materialCount);
  assert.equal(rows[selection.selectedRowOneBased-1][3],selection.publicSourceUrl);
  const archiveReceipt=await s.request(receiptPath(archive.messageId));
  assert.equal(archiveReceipt.sourceEventId,archive.messageId);
  assert.equal(archiveReceipt.domainCommands.length,observed.archive.workCommands);
  assert.deepEqual(await work(),[]);
  assert.deepEqual((await s.request('/v1/topic-rounds')).rounds,[],'archive browsing did not start daily topic selection');

  // Synthetic guard: a newly saved source must not silently shift the previously shown row.
  await s.request('/v1/reading-signals',{signals:[{source:'mac-replay',externalId:'unshown',
    action:'share',url:'https://example.invalid/not-on-captured-page',occurredAt:Date.now()}]});
  const posted={messageId:selection.id,text:replayText};
  await s.request(messages,posted,{status:observed.selection.ingressHttp});
  const acknowledged=await s.until('one original owner acknowledgment and draft receipt',async()=>{
    const receipt=await s.request(receiptPath(selection.id));
    return receipt.replyState==='answered' && receipt.domainCommands.length===observed.selection.newTickets && receipt;
  });
  assert.equal(acknowledged.sourceEventId,selection.id);
  assert.equal(acknowledged.channel,'web');
  assert.equal(acknowledged.domainCommands[0].domainKind,observed.selection.domainCommandKind);
  assert.equal(acknowledged.domainCommands[0].commandAccepted,1);
  assert.deepEqual(acknowledged.channelDeliveries,[],'Web acceptance is not a Feishu delivery receipt');
  const {ticketKey,domainRef:draftId}=acknowledged.domainCommands[0];
  const workStatus='/v1/tickets/'+ticketKey+'/status';
  const lifePath='/v1/operations/drafts/'+draftId+'/lifecycle';
  const registry='/v1/workspaces?taskRef='+encodeURIComponent('draft:'+draftId);
  const assertScope=async()=>{
    assert.deepEqual((await work()).map(item=>item.key),[ticketKey]);
    const life=await s.request(lifePath);
    assert.deepEqual(life.source.urls,[selection.publicSourceUrl]);
    assert.equal(life.source.title,selection.title);
    assert.equal(life.job.ticketKey,ticketKey);
    assert.equal(life.job.revision,observed.ticketFinal.revision);
    assert.equal(life.review,null);
    assert.equal(life.publication,null);
    return life;
  };

  await s.until('first scripted DSH process started',async()=> (await s.trace()).includes('replay:writer:started:1'));
  // The actual Mac manifest records a wrong queued label during Desktop
  // activity. Here a proved headless start must not inherit that bug. The
  // actual Desktop evidence path is independently tested in the native replay.
  await s.until('known fixture process displayed as in progress',async()=> (await s.request(workStatus)).status==='in_progress');
  const original=await assertScope();
  await s.gate('replay-writer-1');
  await s.until('durable same-draft recovery queued after narrow no-delivery condition',async()=>{
    const life=await s.request(lifePath);
    return life.job.reason==='writer_recovery_queued' && life;
  });
  assert.deepEqual((await s.trace()).filter(event=>event.startsWith('replay:writer:started:')),['replay:writer:started:1']);
  // Crash/restart is an additional contract check, not a claim about how the
  // historical Mac run completed. Normal delivery has not consumed a second owner message.
  await s.stop();
  await s.start();
  await s.request(messages,archive);
  await s.request(messages,posted);
  assert.deepEqual(await s.request(receiptPath(selection.id)),acknowledged);
  assert.equal((await s.request(receiptPath(archive.messageId))).sourceEventId,archive.messageId);
  await s.until('only automatic recovery starts after restart',async()=> (await s.trace()).includes('replay:writer:started:2'),22_000);
  const retry=await assertScope();
  assert.notEqual(retry.draft.directory,original.draft.directory,'the retry keeps initial files and writes to a new scoped directory');
  assert.ok((await readdir(original.draft.directory)).every(name=>!observed.ticketFinal.verificationArtifactsAbsent.includes(name)));
  await s.gate('replay-writer-2');
  await s.until('known terminal without manuscript blocks the original draft',async()=>{
    const [life,status]=await Promise.all([s.request(lifePath),s.request(workStatus)]);
    return life.job.reason===observed.ticketFinal.reason && status.status===observed.ticketFinal.status;
  });
  const final=await assertScope();
  assert.equal(final.job.stage,observed.ticketFinal.stage);
  for (const name of observed.ticketFinal.verificationArtifactsAbsent)
    await assert.rejects(stat(join(final.draft.directory,name)),{code:'ENOENT'});
  assert.equal((await readdir(join(final.draft.directory,'sources'))).length,observed.writerAttempts[1].sourceFiles,
    'source-only files are not a verified draft');
  const {sessions}=await s.request(registry);
  const uses=sessions.flatMap(session=>session.uses.map(use=>({use,backend:session.backend,nativeId:session.nativeSessionId})));
  assert.equal(uses.length,observed.writerAttempts.length);
  assert.equal(new Set(uses.map(item=>item.use.operationId)).size,uses.length);
  assert.equal(new Set(uses.map(item=>item.nativeId)).size,uses.length);
  for (const {use,backend} of uses) {
    assert.equal(backend,'dsh');
    assert.equal(use.state,'finished');
    assert.equal(use.receipt.outcome,'completed');
  }
  await s.stop();
  await s.start();
  await s.request(messages,posted);
  assert.equal((await assertScope()).job.reason,observed.ticketFinal.reason);
  assert.deepEqual(await s.request(receiptPath(selection.id)),acknowledged);
  const statusQuestion=replay.inputs[2];
  const beforeRead=await s.request(workStatus);
  await s.request(messages,{...archive,messageId:statusQuestion.id,text:statusQuestion.text});
  const readReceipt=await s.until('natural question sees canonical ticket status without another delegation',async()=>{
    const receipt=await s.request(receiptPath(statusQuestion.id));
    return receipt.replyState==='answered' && receipt;
  });
  const readText=(await s.request(messages)).messages.find(item=>item.id===statusQuestion.id)?.reply;
  assert.equal(readText,`${ticketKey} · ${beforeRead.title} · ${beforeRead.statusNote ?? beforeRead.statusLabel}`);
  assert.match(readText,/写稿已结束.*未交付完整稿件/);
  assert.doesNotMatch(readText,/写稿这一轮还没有结束/);
  assert.equal(readReceipt.domainCommands.length,observed.statusQuestion.delegationCommands);
  assert.deepEqual(readReceipt.channelDeliveries,[]);
  assert.deepEqual(await s.request(workStatus),beforeRead);
  assert.equal((await assertScope()).job.updatedAt,final.job.updatedAt);
  assert.deepEqual((await s.trace()).filter(event=>event.startsWith('replay:')),
    ['replay:archive','replay:selection','replay:writer:started:1','replay:writer:terminal:1','replay:writer:started:2','replay:writer:terminal:2','replay:status']);
  assert.equal((await s.trace()).filter(event=>event.startsWith('review:')).length,observed.ticketFinal.reviewCount);
});

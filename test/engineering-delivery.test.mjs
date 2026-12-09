import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp, readFile, writeFile, rm, mkdir, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from '../dist/core/storage.js';
import { Governance } from '../dist/core/governance.js';
import { prefixCandidates } from '../dist/core/tickets.js';
import { linkedKey, parsePullRequests, TicketPullRequestWatcher } from '../dist/core/ticket-pull-requests.js';
import { EngineeringDelivery, engineeringScope, runDeliveryAgent, agentStatus, issueStatus } from '../dist/business/engineering/engineering-delivery.js';
import { EngineeringPatrol } from '../dist/business/engineering/engineering.js';
import { departmentCall, DepartmentUnavailable, setCallLimit } from '../dist/core/resource-budget.js';
import { engineeringSettings, setEngineeringSettings } from '../dist/business/engineering/engineering-settings.js';
import { historicalDatabase, historicalMigrations } from './helpers/historical-storage.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'perpetua-delivery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  await mkdir(repo);
  execFileSync('git', ['-C', repo, 'init', '-q']);
  await writeFile(join(repo, 'value.mjs'), 'export default 0;');
  const path = join(root, 'employee.sqlite');
  const state = { storage: await Storage.open(path), calls: 0, agent: async () => {}, at: Date.now(), turns: [],
    workspaces: [], quota: async () => {}, available: { codex: 'fixture-codex', claude: 'fixture-claude', dsh: 'fixture-dsh' } };
  const now = () => state.at;
  t.after(() => state.storage.close());
  state.open = () => {
    const g = new Governance(state.storage, { now });
    const delivery = new EngineeringDelivery(state.storage.db, g, 'owner', (kind = 'codex') => ({ kind, bin: 'fixture-' + kind }),
      kind => state.quota(kind), async (agent, workspace, prompt, signal, record, turn) => {
        turn.started?.();
        state.lastRun = { prompt, kind: agent.kind, started: turn.started };
        state.calls++;
        if (workspace !== repo) assert.ok(workspace.startsWith(join(realpathSync(repo), '.worktrees') + '/')
          || workspace.startsWith(realpathSync(path) + '.worktrees/'));
        state.turns.push({ agent, prompt, turn });
        record('{"type":"turn.completed","usage":{"input_tokens":17,"output_tokens":8}}');
        return state.agent(workspace, { agent, prompt, signal, turn });
      }, now, { discover: async () => state.workspaces, agentFor: kind => state.available[kind]
        ? { kind, bin: state.available[kind] } : undefined });
    return { g, delivery, patrol: new EngineeringPatrol(state.storage.db, g, 'owner', { discover: async () => [], delivery, now }) };
  };
  state.reopen = async () => { state.storage.close(); state.storage = await Storage.open(path); return state.open(); };
  const opened = state.open();
  opened.g.command('owner', { version: 1, projectId: 'demo', type: 'CreateProject', commandId: 'create', payload: { title: 'demo', workspace: repo } });
  state.storage.db.prepare("UPDATE projects SET state='active' WHERE id='demo'").run();
  return { repo, state, ...opened };
}

async function approve(g, patrol, scope, delivery) {
  assert.ok(await delivery.setup(scope));
  const report = g.departmentReports('owner', 0).at(-1);
  assert.equal(g.command('owner', { version: 1, projectId: 'demo', expectedVersion: g.status('owner')[0].version, commandId: 'go-' + report.reportId,
    type: 'RecordProjectDirective', payload: { kind: 'choose', sourceReportId: report.reportId, payload: { optionId: 'continue' } } }).verdict, 'allow');
  assert.ok(patrol.applyAnswers());
  return report.reportId;
}

const scope = { projectId: 'demo', goal: 'value must be 1' };
const job = (storage, id) => storage.db.prepare('SELECT * FROM engineering_delivery WHERE report_id=?').get(id);
// The checkout cleanup/reopen contract lives on for work already allocated by an older daemon.
function asLegacyCheckout(state, work) {
  const id=typeof work==='string'?work:work.reportId;
  const record=job(state.storage,id);
  const goal=JSON.parse(record.goal);
  delete goal.agentCheckout;
  goal.ticketWorkspace=true;
  goal.branch=record.ticket_key+'-legacy';
  state.storage.db.prepare('UPDATE engineering_delivery SET goal=? WHERE report_id=?').run(JSON.stringify(goal),id);
  return typeof work==='string'?work:{...work,branch:goal.branch};
}
async function legacyDispatch(state,delivery,input) {
  return asLegacyCheckout(state,await delivery.dispatch(input));
}

const discovered = (repo, sessions) => ({ workspace: repo, title: 'demo', lastActiveAt: null, sources: [], git: null, sessions });

test('a stored scope keeps the goal and placement; acceptance keys from older rows are dropped', () => {
  assert.ok(engineeringScope.safeParse({ projectId: 'demo', goal: 'x' }).success);
  assert.equal(engineeringScope.safeParse({ projectId: 'demo', goal: '' }).success, false);
  const old = engineeringScope.parse({ ...scope, check: 'value.test.mjs', qaEmployeeId: 'qa', requireOwnerReview: true,
    continuation: { maxAttempts: 3, expiresAt: 1 } });
  assert.deepEqual(old, scope);
});

test('one approval lets the agent work in the project and its account is the result', async t => {
  const { repo, state, g, delivery, patrol } = await fixture(t);
  state.agent = async workspace => { await writeFile(join(workspace, 'value.mjs'), 'export default 1;'); return '改好了 value.mjs，提交在 fix-value 分支。'; };
  assert.ok(await delivery.setup(scope));
  assert.equal(await delivery.next(), false, 'nothing runs before the Owner answers');
  const id = await approve(g, patrol, scope, delivery);
  const approval = g.departmentReports('owner', 0).find(report => report.reportId === id);
  assert.equal(approval.decision.options[0].cost, '一次 agent 调用');
  assert.doesNotMatch(JSON.stringify(approval), /验收|QA|测试/);
  assert.ok(await delivery.next());
  assert.equal(state.calls, 1);
  const row = job(state.storage, id);
  assert.equal(row.state, 'in_review', JSON.stringify(g.departmentReports('owner', 0)));
  assert.equal(row.evidence, null);
  assert.equal(await readFile(join(repo, 'value.mjs'), 'utf8'), 'export default 1;');
  const report = g.departmentReports('owner', 0).at(-1);
  assert.equal(report.kind, 'review');
  assert.match(report.summary, /做完了，下面是 agent 的说明。[\s\S]*fix-value[\s\S]*改动在 /);
  assert.equal(JSON.parse(state.storage.db.prepare('SELECT usage FROM department_calls').get().usage)[0].input_tokens, 17);
  assert.equal(await delivery.next(), false);
});

test('preparing another scope leaves the approved job intact until the new Owner choice is applied', async t => {
  const { state, g, delivery, patrol } = await fixture(t);
  state.agent = async workspace => { await writeFile(join(workspace, 'value.mjs'), 'export default 1;'); return '修复完成'; };
  await delivery.setup(scope);
  const first = g.departmentReports('owner', 0).at(-1).reportId;
  assert.equal(delivery.spec('demo'), null, 'an unapproved proposal is not the installed scope');
  await delivery.setup(scope);
  assert.equal(g.departmentReports('owner', 0).at(-1).reportId, first, 'the same pending proposal is idempotent');
  const approved = await approve(g, patrol, scope, delivery);
  const nextScope = { ...scope, goal: 'another goal awaiting approval' };
  await delivery.setup(nextScope);
  const offered = g.departmentReports('owner', 0).at(-1).reportId;
  assert.deepEqual(delivery.spec('demo'), {...scope,agentCheckout:'optional'});
  assert.equal(job(state.storage, approved).state, 'queued');
  assert.equal(job(state.storage, offered).state, 'offered');

  const reopened = await state.reopen();
  assert.deepEqual(reopened.delivery.spec('demo'), {...scope,agentCheckout:'optional'}, 'proposal and approved scope remain separate across restart');
  await reopened.delivery.next();
  assert.equal(job(state.storage, approved).state, 'in_review');
  assert.equal(job(state.storage, offered).state, 'offered');
  assert.equal(state.calls, 1);
  assert.equal(await reopened.delivery.next(), false, 'the proposed goal is never dispatched without a choice');

  assert.equal(reopened.g.command('owner', { version: 1, projectId: 'demo', expectedVersion: reopened.g.status('owner')[0].version,
    commandId: 'approve-replacement', type: 'RecordProjectDirective',
    payload: { kind: 'choose', sourceReportId: offered, payload: { optionId: 'continue' } } }).verdict, 'allow');
  assert.ok(reopened.patrol.applyAnswers());
  assert.deepEqual(reopened.delivery.spec('demo'), {...nextScope,agentCheckout:'optional'});
  assert.equal(job(state.storage, offered).state, 'queued');
});

test('a stale approved proposal cannot replace the installed scope after the project changes', async t => {
  const { state, g, delivery, patrol } = await fixture(t);
  await approve(g, patrol, scope, delivery);
  await delivery.setup({ ...scope, goal: 'new scope' });
  const offered = g.departmentReports('owner', 0).at(-1).reportId;
  for (const [commandId, payload] of [
    ['choose-new-scope', { kind: 'choose', sourceReportId: offered, payload: { optionId: 'continue' } }],
    ['change-before-apply', { kind: 'continue', payload: { constraint: 'project changed before dispatch' } }],
  ]) assert.equal(g.command('owner', { version: 1, projectId: 'demo', expectedVersion: g.status('owner')[0].version,
    commandId, type: 'RecordProjectDirective', payload }).verdict, 'allow');
  assert.ok(patrol.applyAnswers());
  assert.equal(job(state.storage, offered).state, 'blocked');
  assert.deepEqual(delivery.spec('demo'), {...scope,agentCheckout:'optional'});
  assert.equal(state.calls, 0);
});

test('after a restart an interrupted delivery is reported, never sent to the agent again', async t => {
  const { state, g, delivery, patrol } = await fixture(t);
  state.agent = async workspace => { await writeFile(join(workspace, 'value.mjs'), 'export default 1;'); };
  const id = await approve(g, patrol, scope, delivery);
  assert.ok(await delivery.next());
  // Simulate a crash during the agent call: the row was left running.
  state.storage.db.prepare("UPDATE engineering_delivery SET state='running' WHERE report_id=?").run(id);
  const reopened = await state.reopen();
  assert.equal(job(state.storage, id).state, 'interrupted');
  assert.ok(await reopened.delivery.next());
  assert.equal(job(state.storage, id).state, 'blocked');
  assert.match(job(state.storage, id).detail, /被中断.*没有自动重试/);
  assert.equal(await reopened.delivery.next(), false);
  assert.equal(state.calls, 1);
});

test('the agent just does the work and its whole account is the report', async t => {
  const { state, g, delivery, patrol } = await fixture(t);
  const account = '我完成了。' + '改了登录页和接口，'.repeat(120) + '最后一句没被截掉。';
  state.agent = async () => account;
  const id = await approve(g, patrol, { projectId: 'demo', goal: 'prepare a design' }, delivery);
  await delivery.next();
  assert.equal(job(state.storage, id).state, 'in_review');
  assert.ok(job(state.storage, id).detail.includes(account), 'the full account is kept for the secretary');
  const report = g.departmentReports('owner', 0).at(-1);
  assert.equal(report.kind, 'review');
  assert.match(report.summary, /做完了，下面是 agent 的说明/);
  assert.ok(report.summary.length <= 1000);
  assert.equal(delivery.overview()[0].lastAttempt.state, 'done');
  assert.equal(await delivery.next(), false);
});

test('an agent that returns nothing stays unknown and is never replayed', async t => {
  const { state, g, delivery, patrol } = await fixture(t);
  state.agent = async () => undefined;
  const id = await approve(g, patrol, { projectId: 'demo', goal: 'prepare a design' }, delivery);
  await delivery.next();
  assert.equal(job(state.storage, id).state, 'blocked');
  assert.equal(delivery.overview()[0].lastAttempt.state, 'unknown');
  assert.equal(state.storage.db.prepare('SELECT state FROM department_calls').get().state, 'unknown');
  const report = g.departmentReports('owner', 0).at(-1);
  assert.equal(report.kind, 'blocked');
  assert.match(report.summary, /没有回话就结束了.*不知道做到哪一步/);
  assert.doesNotMatch(report.summary, /收到执行输出/);
  assert.equal(await delivery.next(), false);
  const reopened = await state.reopen();
  assert.equal(await reopened.delivery.next(), false);
  assert.equal(state.calls, 1);
});

test('daily call admission waits durably and resumes the same approved job after the local day changes', async t => {
  const { state, g, delivery, patrol } = await fixture(t);
  setCallLimit(state.storage.db, 'owner', 'engineering', 1);
  await departmentCall(state.storage.db, 'owner', null, 'engineering', 'codex', undefined, async () => 'previous call', () => state.at);
  state.agent = async workspace => { await writeFile(join(workspace, 'value.mjs'), 'export default 1;'); return 'fixed'; };
  const id = await approve(g, patrol, scope, delivery);
  await delivery.next();
  const waiting = job(state.storage, id);
  assert.equal(waiting.state, 'awaiting_resource');
  assert.equal(waiting.attempt_count, 0);
  assert.equal(state.calls, 0);
  assert.ok(waiting.retry_at > state.at);
  assert.equal(await delivery.next(), false);
  const reopened = await state.reopen();
  assert.equal(await reopened.delivery.next(), false);
  state.at = waiting.retry_at + 1;
  await reopened.delivery.next();
  assert.equal(state.calls, 1);
  assert.equal(job(state.storage, id).state, 'in_review');
  assert.equal(job(state.storage, id).attempt_count, 1);
});

test('a job waiting for its daily quota reads as Todo, the same status the ticket board counts', async t => {
  const { state, delivery, g, patrol } = await fixture(t);
  setCallLimit(state.storage.db, 'owner', 'engineering', 1);
  await departmentCall(state.storage.db, 'owner', null, 'engineering', 'codex', undefined, async () => 'previous call', () => state.at);
  const employeeId = delivery.team.save({ name: '小林', department: 'engineering', runtime: 'codex', instructions: '先复现再修改' });
  await approve(g, patrol, { ...scope, employeeId }, delivery);
  await delivery.next();
  const waiting = delivery.team.overview().jobs[0];
  assert.deepEqual([waiting.state, waiting.issueStatus.status, waiting.issueStatus.statusNote], ['awaiting_resource', 'todo', '等额度'],
    '等额度 is not someone working, so 公司此刻 and 进行中 must not count it');
});

test('provider admission is retryable only before invocation; unknown execution is not replayed', async t => {
  const { state, g, delivery, patrol } = await fixture(t);
  state.quota = async () => { throw new DepartmentUnavailable('quota_unknown', state.at + 60_000); };
  const id = await approve(g, patrol, scope, delivery);
  await delivery.next();
  assert.equal(job(state.storage, id).state, 'awaiting_resource');
  assert.equal(job(state.storage, id).attempt_count, 0);
  state.at += 60_000;
  state.quota = async () => {};
  state.agent = async () => { throw new DepartmentUnavailable('a callback cannot safely request replay', state.at + 60_000); };
  await delivery.next();
  assert.equal(job(state.storage, id).state, 'blocked');
  assert.equal(state.calls, 1);
  state.at += 60_000;
  assert.equal(await delivery.next(), false);
});

test('a pinned session keeps its own agent even when a newer session uses another tool', async t => {
  const { repo, state, g, delivery, patrol } = await fixture(t);
  state.workspaces = [discovered(repo, [
    { tool: 'codex', sessionId: 'newer-codex', title: 'latest', lastActiveAt: state.at, path: repo },
    { tool: 'claude', sessionId: 'pinned-claude', title: 'pinned', lastActiveAt: state.at - 10 * 86_400_000, path: repo },
  ])];
  g.pinSession('owner', 'demo', { tool: 'claude', sessionId: 'pinned-claude' });
  const checked = [];
  state.quota = async kind => { checked.push(kind); };
  state.agent = async (workspace, { agent, turn }) => {
    assert.equal(agent.kind, 'claude');
    assert.equal(turn.sessionId, 'pinned-claude');
    assert.equal(turn.context.session.reason, 'pinned');
    await writeFile(join(workspace, 'value.mjs'), 'export default 1;');
    return { text: 'fixed', sessionId: 'pinned-claude' };
  };
  await approve(g, patrol, scope, delivery);
  await delivery.next();
  assert.deepEqual(checked, ['claude']);
  assert.equal(delivery.overview()[0].lastAttempt.agent, 'claude');
  assert.equal(delivery.overview()[0].lastAttempt.resultingSessionId, 'pinned-claude');
});

test('a missing pin starts with source-labelled project context instead of pretending to resume it', async t => {
  const { repo, state, g, delivery, patrol } = await fixture(t);
  state.workspaces = [discovered(repo, [])];
  g.pinSession('owner', 'demo', { tool: 'claude', sessionId: 'missing-session' });
  state.agent = async (workspace, { turn, prompt }) => {
    assert.equal(turn.sessionId, null);
    assert.equal(turn.context.session.mode, 'new');
    assert.equal(turn.context.session.missingPin.sessionId, 'missing-session');
    assert.equal(turn.context.project.id, 'demo');
    assert.ok(turn.context.sources.some(source => source.startsWith('project:demo@')));
    assert.match(turn.context.digest, /^[a-f0-9]{64}$/);
    assert.match(prompt, /项目现状（供参考，不是新的授权）/); assert.doesNotMatch(prompt, /"capturedAt"/);
    await writeFile(join(workspace, 'value.mjs'), 'export default 1;');
    return { text: 'fixed from context', sessionId: 'replacement-session' };
  };
  await approve(g, patrol, scope, delivery);
  await delivery.next();
  assert.equal(delivery.overview()[0].lastAttempt.resultingSessionId, 'replacement-session');
});

test('an unavailable pinned tool is not silently replaced with the default agent', async t => {
  const { repo, state, g, delivery, patrol } = await fixture(t);
  state.workspaces = [discovered(repo, [{ tool: 'claude', sessionId: 'pinned', title: null, lastActiveAt: state.at, path: repo }])];
  g.pinSession('owner', 'demo', { tool: 'claude', sessionId: 'pinned' });
  delete state.available.claude;
  const id = await approve(g, patrol, scope, delivery);
  await delivery.next();
  assert.equal(state.calls, 0);
  assert.equal(job(state.storage, id).state, 'blocked');
  assert.match(g.departmentReports('owner', 0).at(-1).summary, /未改用其他工具/);
});

test('an unrelated project edit lets the running call finish', async t => {
  const { state, g, delivery, patrol } = await fixture(t);
  state.agent = async workspace => {
    assert.equal(g.command('owner', { version: 1, projectId: 'demo', expectedVersion: g.status('owner')[0].version,
      commandId: 'changed-while-running', type: 'RecordProjectDirective', payload: { kind: 'continue', payload: { constraint: 'new note' } } }).verdict, 'allow');
    await new Promise(resolve => setTimeout(resolve, 300));
    await writeFile(join(workspace, 'value.mjs'), 'export default 1;');
    return 'fixed';
  };
  const id = await approve(g, patrol, scope, delivery);
  await delivery.next();
  assert.equal(state.calls, 1);
  assert.equal(delivery.overview()[0].lastAttempt.state, 'done');
  assert.equal(job(state.storage, id).state, 'in_review');
  assert.equal(await delivery.next(), false);
});

test('pausing the project cancels the running call', async t => {
  const { state, g, delivery, patrol } = await fixture(t);
  state.agent = async (_workspace, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    state.storage.db.prepare("UPDATE projects SET state='paused' WHERE id='demo'").run();
  });
  const id = await approve(g, patrol, scope, delivery);
  await delivery.next();
  assert.equal(state.calls, 1);
  assert.equal(job(state.storage, id).state, 'blocked');
  assert.equal(delivery.overview()[0].lastAttempt.state, 'unknown');
  assert.equal(await delivery.next(), false);
});

test('a session started outside the workspace is not resumed there; one inside is resumed in its own directory', async t => {
  const { repo, state, g, delivery, patrol } = await fixture(t);
  const worktree = await mkdtemp(join(tmpdir(), 'perpetua-worktree-'));
  t.after(() => rm(worktree, { recursive: true, force: true }));
  const sub = join(repo, 'packages', 'app');
  await mkdir(sub, { recursive: true });
  state.workspaces = [discovered(repo, [{ tool: 'claude', sessionId: 'from-worktree', title: null, lastActiveAt: state.at, path: worktree }])];
  state.agent = async (_workspace, { agent, turn }) => {
    assert.equal(agent.kind, 'codex');
    assert.equal(turn.sessionId, null);
    assert.equal(turn.cwd, undefined);
    assert.equal(turn.context.session.reason, 'session_outside_workspace');
    return 'not fixed';
  };
  await approve(g, patrol, scope, delivery);
  await delivery.next();
  assert.equal(state.calls, 1);

  state.workspaces = [discovered(repo, [{ tool: 'claude', sessionId: 'from-subdirectory', title: null, lastActiveAt: state.at, path: sub }])];
  state.agent = async (workspace, { agent, turn }) => {
    assert.equal(agent.kind, 'claude');
    assert.equal(turn.sessionId, 'from-subdirectory');
    assert.equal(turn.cwd, realpathSync(sub));
    await writeFile(join(workspace, 'value.mjs'), 'export default 1;');
    return 'fixed';
  };
  await approve(g, patrol, { ...scope, goal: 'resume in the subdirectory' }, delivery);
  await delivery.next();
  assert.equal(state.calls, 2);
  assert.equal(delivery.overview()[0].state, 'in_review');
});

test('a newly approved scope stops the queued job it replaced', async t => {
  const { state, g, delivery, patrol } = await fixture(t);
  state.agent = async () => 'done';
  const id = await approve(g, patrol, { ...scope, goal: 'original scope' }, delivery);
  await approve(g, patrol, { ...scope, goal: 'a newly approved replacement scope' }, delivery);
  await delivery.next();
  assert.equal(job(state.storage, id).state, 'blocked');
  assert.equal(state.calls, 0);
});

test('the real CLI wrapper uses the repository-supported resume arguments and captures session receipts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perpetua-agent-args-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // No DSH desktop app here: the headless CLI arguments are what this test checks, never the Owner's real app.
  const oldDshHome = process.env.DSH_HOME; process.env.DSH_HOME = join(root, 'no-dsh-desktop');
  t.after(() => { if (oldDshHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldDshHome; });
  const bin = join(root, 'fake-agent');
  await writeFile(bin, `#!${process.execPath}\nimport { writeFileSync } from 'node:fs';
const args = process.argv.slice(2); writeFileSync('args.json', JSON.stringify(args));
process.stdin.resume(); process.stdin.on('end', () => {
  if (args.includes('--profile')) console.log(JSON.stringify({type:'final',reason:{kind:'completed'},text:'ok',sessionId:'reported-dsh'}));
  else if (args.includes('--output-format')) console.log(JSON.stringify({is_error:false,result:'ok',session_id:'reported-claude'}));
  else { console.log(JSON.stringify({type:'thread.started',thread_id:'reported-codex'})); console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'ok'}})); }
});\n`);
  await chmod(bin, 0o755);
  for (const kind of ['codex', 'claude', 'dsh']) {
    const recorded = [];
    const reply = await runDeliveryAgent({ kind, bin }, root, 'do the approved work', undefined, () => {},
      { sessionId: 'prior-' + kind, context: {}, recordSession: id => recorded.push(id) });
    const args = JSON.parse(await readFile(join(root, 'args.json'), 'utf8'));
    const flag = kind === 'codex' ? 'resume' : kind === 'claude' ? '--resume' : '--session-id';
    assert.equal(args[args.indexOf(flag) + 1], 'prior-' + kind);
    assert.equal(args.includes('--no-session-persistence'), false);
    assert.equal(reply.sessionId, 'reported-' + kind);
    assert.deepEqual(recorded, ['reported-' + kind]);
  }
});

test('a named employee claims once, uses their runtime and reports the result', async t => {
  const { state, delivery, g, patrol } = await fixture(t);
  const profile = { name: '小林', department: 'engineering', runtime: 'claude', instructions: '先复现再修改' };
  const employeeId = delivery.team.save(profile);
  const writerId = delivery.team.save({ ...profile, name: '阿禾', department: 'operations' });
  assert.equal(await delivery.setup({ ...scope, employeeId: writerId }), false);
  assert.equal(await delivery.setup({ ...scope, employeeId: 'missing' }), false);
  await approve(g, patrol, { ...scope, employeeId }, delivery);
  assert.equal(delivery.team.overview().jobs[0].runtime, null);
  state.agent = async workspace => {
    const job = delivery.team.overview().jobs[0];
    assert.equal(job.employeeId, employeeId);
    assert.equal(job.state, 'running');
    assert.equal(job.runtime, 'claude');
    await writeFile(join(workspace, 'value.mjs'), 'export default 1;');
    return '已修复导出';
  };
  await Promise.all([delivery.next(), delivery.next()]);
  assert.equal(state.calls, 1);
  assert.match(state.lastRun.prompt, /小林[\s\S]*先复现再修改/);
  assert.equal(g.departmentReports('owner', 0).filter(report => report.kind === 'accepted').length, 1);
  assert.equal(g.departmentReports('owner', 0).at(-1).kind, 'review');
  const reopened = await state.reopen();
  assert.equal(reopened.delivery.team.overview().jobs[0].state, 'in_review');
  assert.match(reopened.delivery.team.overview().jobs[0].detail, /已修复导出/);
});

test('a named employee works with the runtime and instructions frozen at approval', async t => {
  const { repo, state, delivery, g, patrol } = await fixture(t);
  const employeeId = delivery.team.save({ name: '研发', department: 'engineering', runtime: 'claude', instructions: '核对产物' });
  state.agent = async () => {
    await writeFile(join(repo, 'value.mjs'), 'export default 1;');
    return '成果位于 value.mjs';
  };
  const reportId = await approve(g, patrol, { ...scope, employeeId }, delivery);
  delivery.team.save({ id: employeeId, name: '研发', department: 'engineering', runtime: 'dsh', instructions: '新工单指令' });
  await delivery.next();
  assert.equal(state.lastRun.kind,'claude');
  assert.match(state.lastRun.prompt,/核对产物/);
  assert.doesNotMatch(state.lastRun.prompt,/新工单指令/);
  assert.equal(job(state.storage, reportId).state, 'in_review');
  assert.equal(await delivery.next(), false);
  assert.equal(state.calls, 1);
});

test('two historical tickets edit the same path in separate worktrees; recovery reports the interruption without re-sending', async t => {
  const { repo, state, delivery, g, patrol } = await fixture(t);
  execFileSync('git',['-C',repo,'add','.']);
  execFileSync('git',['-C',repo,'-c','user.name=fixture','-c','user.email=fixture@example.org','commit','-qm','base']);
  // Distinct providers can still run in parallel. Codex calls now share one local provider admission slot.
  const assign = async (name, runtime) => {
    const employeeId = delivery.team.save({ name, department:'engineering', runtime, instructions:'' });
    return approve(g,patrol,{ ...scope,employeeId,goal:'修复 ' + name },delivery);
  };
  const first = asLegacyCheckout(state,await assign('A', 'codex'));
  const second = asLegacyCheckout(state,await assign('B', 'claude'));
  const workspaces = new Set();
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  // Both Git worktrees must be prepared on the runner. Keep a watchdog for a real concurrency
  // regression, but don't treat slow Git setup as proof that dispatch was serialized.
  const timeout = setTimeout(release,20_000);
  state.agent = async workspace => {
    workspaces.add(workspace);
    if (workspaces.size === 2) release();
    await barrier;
    assert.equal(workspaces.size,2,'both independent workers should reach the agent barrier');
    await writeFile(join(workspace,'value.mjs'),'export default 1;');
    return '已修复';
  };
  try { await Promise.all([delivery.next(),delivery.next()]); } finally { clearTimeout(timeout); }
  for (const id of [first,second]) {
    const row = job(state.storage,id);
    assert.equal(row.state,'in_review',row.detail);
    assert.ok(workspaces.has(row.worktree));
    assert.match(row.detail,/改动在 .*，还没合进主目录。改了 1 个文件：value\.mjs。/);
  }
  assert.equal(await readFile(join(repo,'value.mjs'),'utf8'),'export default 0;');
  state.storage.db.prepare("UPDATE engineering_delivery SET state='running',exit_confirmed=0,worker_pid=? WHERE report_id=?").run(process.pid,first);
  const reopened = await state.reopen();
  await reopened.delivery.next();
  assert.equal(job(state.storage,first).state,'awaiting_worker');
  state.storage.db.prepare('UPDATE engineering_delivery SET worker_pid=2147483647,retry_at=0 WHERE report_id=?').run(first);
  await reopened.delivery.next();
  assert.equal(job(state.storage,first).state,'blocked');
  assert.match(job(state.storage,first).detail,/被中断/);
  state.storage.db.prepare("UPDATE engineering_delivery SET state='running',exit_confirmed=0,worker_pid=NULL WHERE report_id=?").run(second);
  const unknown = await state.reopen();
  await unknown.delivery.next();
  assert.equal(job(state.storage,second).state,'unknown_start');
  assert.equal(await unknown.delivery.next(),false);
  assert.ok(unknown.delivery.confirmStopped({ reportId:second,attempt:1 }));
  await unknown.delivery.next();
  assert.equal(job(state.storage,second).state,'blocked');
  assert.equal(state.calls,2);
});

test('the engineering patrol leaves projects with a human decision or worker recovery pending', async t => {
  const { state, g, patrol, delivery } = await fixture(t);
  const employeeId = delivery.team.save({ name:'小林',department:'engineering',instructions:'',runtime:null });
  const reportId = await approve(g, patrol, { ...scope, employeeId }, delivery);
  const setState = state.storage.db.prepare('UPDATE engineering_delivery SET state=? WHERE report_id=?');
  state.at += 4 * 86_400_000;
  for (const status of ['running','unknown_start','awaiting_worker']) {
    setState.run(status,reportId);
    assert.equal((await patrol.patrol('2026-12-07')).stalled,0,status);
  }
  setState.run('done',reportId);
  assert.equal((await patrol.patrol('2026-12-07')).stalled,1);
});

test('default secretary dispatch lets the agent decide while explicit main and worktree choices are respected', async t => {
  const { repo, state, delivery } = await fixture(t);
  const git=(...args)=>execFileSync('git',['-C',repo,'-c','user.name=T','-c','user.email=t@example.invalid',...args],{encoding:'utf8'}).trim();
  git('add','.'); git('commit','-qm','initial');
  const make=(goal,workspace)=>delivery.dispatch({projectId:'demo',goal,workspace,session:{mode:'new',tool:'codex'}});
  const auto=await make('只读调查','auto');
  state.agent=async (path,{prompt})=>{
    assert.equal(path,repo);
    assert.match(prompt,/是否创建 worktree 由你/);
    assert.deepEqual(git('worktree','list','--porcelain').split('\n').filter(line=>line.startsWith('worktree ')),['worktree '+realpathSync(repo)]);
    return '调查完成。\n执行目录：'+realpathSync(repo);
  };
  await delivery.next();
  assert.equal(job(state.storage,auto.reportId).worktree,null);
  const main=await make('主目录检查','main');
  state.agent=async (path,{prompt})=>{
    assert.equal(path,repo);
    assert.match(prompt,/按老板要求在项目主目录工作/);
    return '确认完成。\n执行目录：'+realpathSync(repo);
  };
  await delivery.next();
  assert.equal(job(state.storage,main.reportId).state,'in_review');
  const required=await make('隔离修改','worktree');
  state.agent=async (path,{prompt})=>{
    assert.equal(path,repo);
    assert.match(prompt,/先自行创建并进入独立 Git worktree/);
    return '没有选择工作树。\n执行目录：'+realpathSync(repo);
  };
  await delivery.next();
  assert.equal(job(state.storage,required.reportId).state,'blocked');
  assert.equal(job(state.storage,required.reportId).artifact_digest,null);
});

test('two default tickets wait while the first agent might still use the project root', async t => {
  const { repo,state,delivery }=await fixture(t);
  const git=(...args)=>execFileSync('git',['-C',repo,'-c','user.name=T','-c','user.email=t@example.invalid',...args]);
  git('add','.');git('commit','-qm','initial');
  for(const goal of ['First','Second']) await delivery.dispatch({projectId:'demo',goal,session:{mode:'new'}});
  const began=Promise.withResolvers(),finish=Promise.withResolvers();
  state.agent=async ()=>{began.resolve();await finish.promise;return '完成。';};
  const run=delivery.next();
  await began.promise;
  assert.equal(await delivery.next(),false);
  finish.resolve();await run;
});

test('finished work waits for the 老板 to look; a revision continues in its own session and close completes it', async t => {
  const { repo, state, delivery } = await fixture(t);
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim();
  git('add', '-A');
  git('commit', '-qm', 'init');
  const latest = id => JSON.parse(state.storage.db.prepare(`SELECT body FROM department_reports WHERE json_extract(body,'$.factKey')=?
    ORDER BY sequence DESC LIMIT 1`).get('delivery-' + id).body);
  const first = await delivery.dispatch({ projectId: 'demo', goal: '把登录修完', session: { mode: 'new', tool: 'codex' } });
  state.agent = async () => ({ text: '登录修好了。', sessionId: 'sess-login' });
  assert.equal(await delivery.next(), true);
  let row = job(state.storage, first.reportId);
  assert.equal(row.state, 'in_review');
  assert.match(row.detail, /「把登录修完」做完了，下面是 agent 的说明。\n\n登录修好了。/);
  assert.equal(latest(first.reportId).kind, 'review');
  assert.equal(await delivery.next(), false, 'nothing is retried or checked');

  // Work waiting for a look does not prevent another ticket from getting its own checkout.
  assert.equal(delivery.pending('demo'), false);
  const second = await delivery.dispatch({ projectId: 'demo', goal: '改文案', session: { mode: 'new' } });
  assert.equal(second.branch,null);
  assert.match(second.where, /由 Agent 判断是否需要工作树/);
  assert.ok(delivery.cancel({ reportId: second.reportId, attempt: 1 }));
  assert.equal(delivery.close({ reportId: second.reportId }), false, 'a cancelled job cannot be closed');

  // He asks for changes: the same job, its next attempt, in the session it ended in, with his words.
  assert.deepEqual(delivery.revise({ reportId: first.reportId, note: '记住我也加上' }), { status: 'queued', reportId: first.reportId, attempt: 2 });
  // More words before it starts belong to the same queued attempt.
  assert.deepEqual(delivery.revise({ reportId: first.reportId, note: '再来' }), { status: 'pending', reportId: first.reportId, attempt: 2 });
  assert.equal(job(state.storage, first.reportId).state, 'queued');
  state.agent = async (_workspace, { prompt, turn }) => {
    assert.equal(turn.sessionId, 'sess-login');
    assert.match(prompt, /原来的目标：把登录修完/);
    assert.match(prompt, /老板的话：记住我也加上\n\n老板后来又说：\n- 再来/);
    assert.doesNotMatch(prompt, /你上一轮交回的说明|验收|测试命令/);
    return { text: '记住我加好了。', sessionId: 'sess-login' };
  };
  assert.equal(await delivery.next(), true);
  row = job(state.storage, first.reportId);
  assert.deepEqual([row.state, row.attempt, row.attempt_count, row.pending_notes], ['in_review', 2, 2, null], 'words the attempt had are settled');
  assert.deepEqual(delivery.ticketDetail(first.ticketKey).sessions, [
    { backend:'codex',ticketKey:first.ticketKey,nativeSessionId:'sess-login',cwd:repo,state:'done',startedAt:state.at },
  ], 'older attempt records preserve the original cwd and deduplicate a resumed session without a registry');
  assert.equal(state.storage.db.prepare('SELECT owner_notes FROM engineering_delivery_attempts WHERE report_id=? AND attempt=2').get(first.reportId).owner_notes,
    JSON.stringify(['再来']));
  assert.match(row.detail, /记住我加好了。/);
  assert.equal(state.calls, 2);
  const history = state.storage.db.prepare('SELECT attempt,detail,evidence FROM engineering_attempt_history WHERE report_id=?').all(first.reportId);
  assert.deepEqual(history.map(item => [item.attempt, JSON.parse(item.evidence).revisionNote]), [[1, '记住我也加上']]);
  assert.match(history[0].detail, /登录修好了。/);

  // He says it is fine: complete.
  assert.equal(delivery.close({ reportId: first.reportId }), true);
  assert.equal(job(state.storage, first.reportId).state, 'done');
  assert.equal(latest(first.reportId).kind, 'result');
  assert.match(latest(first.reportId).summary, /「把登录修完」老板看过，完成。/);
  assert.equal(delivery.close({ reportId: first.reportId }), false);

  // The next day he says it still has a problem: the same job reopens in its own session.
  assert.deepEqual(delivery.revise({ reportId: first.reportId, note: '登录又坏了，再改' }), { status: 'queued', reportId: first.reportId, attempt: 3 });
  state.agent = async (_workspace, { prompt, turn }) => {
    assert.equal(turn.sessionId, 'sess-login');
    assert.match(prompt, /这件事之前已经收尾，老板说还有问题，接着做。/);
    assert.match(prompt, /老板的话：登录又坏了，再改/);
    return { text: '又修好了。', sessionId: 'sess-login' };
  };
  assert.equal(await delivery.next(), true);
  row = job(state.storage, first.reportId);
  assert.deepEqual([row.state, row.attempt], ['in_review', 3]);
  assert.match(latest(first.reportId).summary, /重开「把登录修完」|又修好了/);
});

test('words added while an attempt runs go on in the same session as soon as it hands back', async t => {
  const { repo, state, delivery } = await fixture(t);
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init']);
  const first = await delivery.dispatch({ projectId: 'demo', goal: '修飞书配对', session: { mode: 'new', tool: 'claude' } });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  state.agent = async () => { await gate; return { text: '配对修好了。', sessionId: 'sess-pair' }; };
  const running = delivery.next();
  for (let i = 0; i < 100 && job(state.storage, first.reportId).state !== 'running'; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(job(state.storage, first.reportId).state, 'running');

  assert.deepEqual(delivery.revise({ reportId: first.reportId, note: '顺便修重连' }), { status: 'pending', reportId: first.reportId, attempt: 1 });
  assert.deepEqual(delivery.revise({ reportId: first.reportId, note: '顺便修重连' }), { status: 'pending', reportId: first.reportId, attempt: 1 },
    'the same words sent twice are kept once');
  assert.ok(delivery.revise({ reportId: first.reportId, note: '把测试补全' }));
  assert.equal(delivery.overview('demo')[0].pendingNotes, 2);
  release();
  assert.equal(await running, true);

  // It handed back and went straight on: not waiting for a look, the same job, its next attempt.
  let row = job(state.storage, first.reportId);
  assert.deepEqual([row.state, row.attempt, row.pending_notes], ['queued', 2, null]);
  const history = state.storage.db.prepare('SELECT detail,evidence FROM engineering_attempt_history WHERE report_id=?').all(first.reportId);
  assert.deepEqual(history.map(item => JSON.parse(item.evidence)), [{ revisionNote: '顺便修重连\n\n把测试补全', from: 'running' }]);
  assert.match(history[0].detail, /配对修好了。/);

  state.agent = async (_workspace, { prompt, turn }) => {
    assert.equal(turn.sessionId, 'sess-pair');
    assert.match(prompt, /你上一轮做的时候，老板又追加了要求，接着做。/);
    assert.match(prompt, /老板的话：顺便修重连\n\n把测试补全/);
    return { text: '重连和测试都好了。', sessionId: 'sess-pair' };
  };
  assert.equal(await delivery.next(), true);
  row = job(state.storage, first.reportId);
  assert.deepEqual([row.state, row.attempt, row.pending_notes], ['in_review', 2, null]);
  assert.equal(state.calls, 2);
});

test('words added while an attempt runs wait when it ends blocked, and go with his next revise', async t => {
  const { repo, state, delivery } = await fixture(t);
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init']);
  const first = await delivery.dispatch({ projectId: 'demo', goal: '接上支付', session: { mode: 'new', tool: 'codex' } });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  state.agent = async () => { await gate; return { text: '缺测试密钥。\n状态：blocked', sessionId: 'pay' }; };
  const running = delivery.next();
  for (let i = 0; i < 100 && job(state.storage, first.reportId).state !== 'running'; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(delivery.revise({ reportId: first.reportId, note: '顺便加退款' }));
  release();
  assert.equal(await running, true);
  let row = job(state.storage, first.reportId);
  assert.deepEqual([row.state, row.pending_notes], ['blocked', JSON.stringify(['顺便加退款'])]);
  assert.equal(await delivery.next(), false, 'blocked work does not go on by itself');

  assert.deepEqual(delivery.revise({ reportId: first.reportId, note: '密钥在 .env.example 里' }), { status: 'queued', reportId: first.reportId, attempt: 2 });
  state.agent = async (_workspace, { prompt }) => {
    assert.match(prompt, /老板的话：顺便加退款\n\n密钥在 \.env\.example 里/);
    return { text: '支付和退款都接上了。', sessionId: 'pay' };
  };
  assert.equal(await delivery.next(), true);
  row = job(state.storage, first.reportId);
  assert.deepEqual([row.state, row.pending_notes], ['in_review', null]);
});

test('closing settles words still waiting, and cancelled or parked work is not revised', async t => {
  const { repo, state, delivery } = await fixture(t);
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init']);
  const parked = await delivery.dispatch({ projectId: 'demo', goal: '以后再说', session: { mode: 'new' }, backlog: true });
  assert.equal(delivery.revise({ reportId: parked.reportId, note: '加点东西' }), false, 'parked work starts with start, not revise');
  const first = await delivery.dispatch({ projectId: 'demo', goal: '写说明', session: { mode: 'new', tool: 'codex' }, workspace: 'worktree' });
  state.agent = async () => '写好了。\n状态：blocked';
  assert.equal(await delivery.next(), true);
  assert.equal(job(state.storage, first.reportId).state, 'blocked');
  state.storage.db.prepare("UPDATE engineering_delivery SET pending_notes=? WHERE report_id=?").run(JSON.stringify(['迟到的话']), first.reportId);
  assert.ok(delivery.close({ reportId: first.reportId }));
  assert.equal(job(state.storage, first.reportId).pending_notes, null);
  const cancelled = await delivery.dispatch({ projectId: 'demo', goal: '不做了', session: { mode: 'new' }, workspace: 'worktree' });
  assert.ok(delivery.cancel({ reportId: cancelled.reportId, attempt: 1 }));
  assert.equal(delivery.revise({ reportId: cancelled.reportId, note: '还是做吧' }), false);
});

test('a revision whose old session is gone starts a new one with the last account', async t => {
  const { repo, state, delivery } = await fixture(t);
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init']);
  const first = await delivery.dispatch({ projectId: 'demo', goal: '写说明', session: { mode: 'new', tool: 'codex' } });
  state.agent = async () => '写好了 README。';
  assert.equal(await delivery.next(), true);
  assert.ok(delivery.revise({ reportId: first.reportId, note: '加上安装步骤' }));
  state.agent = async (_workspace, { prompt, turn }) => {
    assert.equal(turn.sessionId, null);
    assert.match(prompt, /## 你上一轮交回的说明\n.*「写说明」做完了/);
    assert.match(prompt, /老板的话：加上安装步骤/);
    return '加好了。';
  };
  assert.equal(await delivery.next(), true);
  assert.equal(job(state.storage, first.reportId).state, 'in_review');
});

test('the agent decides In Review or Blocked with its last status line, which is not kept in the account', () => {
  assert.deepEqual(agentStatus('改好了。\n状态：in_review'), { status: 'in_review', account: '改好了。' });
  assert.deepEqual(agentStatus('缺数据库密码，没法连。\n\n状态: blocked\n'), { status: 'blocked', account: '缺数据库密码，没法连。' });
  assert.equal(agentStatus('状态：blocked\n后来补上了\n状态：in_review').status, 'in_review', 'the last status line wins');
  assert.equal(agentStatus('做完了，没写状态').status, 'in_review');
  assert.equal(agentStatus('状态：卡住了').status, 'in_review', 'a garbled status line counts as delivered');
  assert.equal(agentStatus('状态：卡住了').account, '');
  const shown = state => issueStatus(state).statusLabel;
  assert.deepEqual(['backlog', 'offered', 'queued', 'awaiting_resource', 'running', 'interrupted', 'draining', 'unknown_start',
    'in_review', 'done', 'blocked', 'cancelled'].map(shown),
  ['Backlog', 'Backlog', 'Todo', 'Todo', 'In Progress', 'In Progress', 'In Progress', 'In Progress', 'In Review', 'Done', 'Blocked', 'Cancelled']);
  assert.match(issueStatus('unknown_start').statusNote, /confirm-stopped/);
});

test('a blocked agent says what is missing; the 老板 supplies it with revise or closes it', async t => {
  const { repo, state, delivery } = await fixture(t);
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init']);
  const first = await delivery.dispatch({ projectId: 'demo', goal: '接上支付', session: { mode: 'new', tool: 'codex' } });
  state.agent = async (_workspace, { prompt }) => {
    assert.match(prompt, /状态：in_review」；缺东西做不下去写「状态：blocked」/);
    return { text: '缺支付平台的测试密钥，没法联调。\n状态：blocked', sessionId: 'pay' };
  };
  assert.equal(await delivery.next(), true);
  let row = job(state.storage, first.reportId);
  assert.equal(row.state, 'blocked');
  assert.match(row.detail, /「接上支付」卡住了，缺的东西在 agent 的说明里，下面是 agent 的说明。\n\n缺支付平台的测试密钥，没法联调。\n\n改动在/);
  assert.doesNotMatch(row.detail, /状态：/);
  assert.equal(await delivery.next(), false, 'blocked work is not retried');
  assert.equal(delivery.pending('demo'), false, 'blocked work does not occupy the project');

  assert.ok(delivery.revise({ reportId: first.reportId, note: '密钥在 .env.example 里' }));
  state.agent = async (_workspace, { prompt, turn }) => {
    assert.equal(turn.sessionId, 'pay');
    assert.match(prompt, /你上一轮卡住了，老板补上了缺的东西/);
    assert.match(prompt, /老板的话：密钥在 \.env\.example 里/);
    return { text: '还是连不上，平台在维护。\n状态：blocked', sessionId: 'pay' };
  };
  assert.equal(await delivery.next(), true);
  row = job(state.storage, first.reportId);
  assert.deepEqual([row.state, row.attempt], ['blocked', 2]);
  assert.ok(delivery.close({ reportId: first.reportId }), 'he may call blocked work done');
  assert.equal(job(state.storage, first.reportId).state, 'done');
});

test('Backlog never starts an agent or occupies the project; start moves it to Todo and parking finished work resumes its session', async t => {
  const { repo, state, delivery } = await fixture(t);
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init']);
  const parked = await delivery.dispatch({ projectId: 'demo', goal: '以后加深色模式', session: { mode: 'new', tool: 'codex' }, backlog: true });
  assert.deepEqual([parked.status, parked.state], ['queued', 'backlog']);
  assert.equal(job(state.storage, parked.reportId).state, 'backlog');
  assert.equal(delivery.overview()[0].statusLabel, 'Backlog');
  assert.equal(await delivery.next(), false, 'Backlog never starts an agent');
  assert.equal(delivery.pending('demo'), false);
  const other = await delivery.dispatch({ projectId: 'demo', goal: '修个错字', session: { mode: 'new' } });
  assert.equal(other.branch,null,'the ticket branch is chosen by the agent');
  assert.ok(delivery.park({ reportId: other.reportId }), 'work not started yet can be parked');
  assert.equal(delivery.park({ reportId: other.reportId }), false);
  assert.equal(delivery.start({ reportId: 'missing' }), false);

  // The project changed while the work sat in Backlog; starting it runs under the version he sees now.
  state.storage.db.prepare("UPDATE projects SET version=version+1 WHERE id='demo'").run();
  assert.deepEqual(delivery.start({ reportId: parked.reportId }), { status: 'queued', reportId: parked.reportId, attempt: 1 });
  assert.equal(job(state.storage, parked.reportId).project_version,
    state.storage.db.prepare("SELECT version FROM projects WHERE id='demo'").get().version);
  state.agent = async () => ({ text: '加好了。', sessionId: 'dark' });
  assert.equal(await delivery.next(), true);
  assert.equal(job(state.storage, parked.reportId).state, 'in_review');

  // Finished work parked and started again continues as its next attempt in the same session.
  assert.ok(delivery.park({ reportId: parked.reportId }));
  assert.equal(job(state.storage, parked.reportId).state, 'backlog');
  assert.deepEqual(delivery.start({ reportId: parked.reportId }), { status: 'queued', reportId: parked.reportId, attempt: 2 });
  state.agent = async (_workspace, { prompt, turn }) => {
    assert.equal(turn.sessionId, 'dark');
    assert.match(prompt, /这件事之前放下了，现在接着做/);
    return { text: '接着调好了。', sessionId: 'dark' };
  };
  assert.equal(await delivery.next(), true);
  assert.equal(job(state.storage, parked.reportId).state, 'in_review');
  assert.equal(state.calls, 2, 'the parked typo fix never ran');
});

test('ticket prefixes come from the project name, stay unique per owner and never change', () => {
  assert.equal(prefixCandidates('perpetua')[0], 'PP');
  assert.equal(prefixCandidates('alphaagents')[0], 'AA');
  assert.equal(prefixCandidates('secretary-tool')[0], 'ST');
  assert.equal(prefixCandidates('wechatGame')[0], 'WG');
  assert.deepEqual(prefixCandidates('项目'), []);
});

test('each piece of engineering work gets a ticket key; keys name the work in every command', async t => {
  const { repo, state, delivery } = await fixture(t);
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init']);
  const first = await delivery.dispatch({ projectId: 'demo', goal: '调试 Perpetua', session: { mode: 'new', tool: 'codex' } });
  const second = await delivery.dispatch({ projectId: 'demo', goal: '修飞书配对', session: { mode: 'new' }, workspace: 'worktree', backlog: true });
  assert.deepEqual([first.ticketKey, second.ticketKey], ['DD-00001', 'DD-00002']);
  assert.equal(job(state.storage, first.reportId).ticket_key, 'DD-00001');
  assert.deepEqual(delivery.tickets.get('DD-00001'), { key: 'DD-00001', projectId: 'demo', seq: 1, department: 'engineering', title: '调试 Perpetua',
    recordKind: 'engineering', recordId: first.reportId, generation: 1, keepOpen: false, createdAt: state.at, generationStartedAt: null });
  assert.equal(delivery.overview('demo').find(item => item.reportId === first.reportId).ticketKey, 'DD-00001');

  state.agent = async () => ({ text: '打包好了。', sessionId: 'sess-debug' });
  assert.equal(await delivery.next(), true);
  // The 8 PR reviews continue the same ticket by its key, in the same session.
  assert.deepEqual(delivery.revise({ reportId: 'DD-00001', note: '给这 8 个 PR 各 @codex review' }), { status: 'queued', reportId: first.reportId, attempt: 2 });
  state.agent = async (_workspace, { turn }) => { assert.equal(turn.sessionId, 'sess-debug'); return { text: '都请了。', sessionId: 'sess-debug' }; };
  assert.equal(await delivery.next(), true);
  assert.ok(delivery.close({ reportId: 'DD-00001' }));
  assert.equal(job(state.storage, first.reportId).state, 'done');
  assert.equal(delivery.revise({ reportId: 'DD-09999', note: '没有这张单' }), false);

  // Another project gets its own prefix; a taken prefix is never reused.
  state.storage.db.prepare('INSERT INTO project_ticket_prefixes(owner_id,project_id,prefix,next_seq) VALUES (?,?,?,1)').run('owner', 'other', 'PP');
  assert.equal(delivery.tickets.prefix('perpetua'), 'PE');
});

test('work recorded before tickets gets keys in creation order once, and keeps them across restarts', async t => {
  const { state, delivery } = await fixture(t);
  const one = await delivery.dispatch({ projectId: 'demo', goal: '旧活一', session: { mode: 'new' }, backlog: true });
  const two = await delivery.dispatch({ projectId: 'demo', goal: '旧活二', session: { mode: 'new' }, backlog: true });
  const db = state.storage.db;
  db.exec("UPDATE engineering_delivery SET ticket_key=NULL; DELETE FROM tickets; UPDATE project_ticket_prefixes SET next_seq=1");
  let reopened = await state.reopen();
  assert.deepEqual([job(state.storage, one.reportId).ticket_key, job(state.storage, two.reportId).ticket_key], ['DD-00001', 'DD-00002']);
  reopened = await state.reopen();
  assert.deepEqual([job(state.storage, one.reportId).ticket_key, job(state.storage, two.reportId).ticket_key], ['DD-00001', 'DD-00002']);
  assert.equal(state.storage.db.prepare('SELECT count(*) AS n FROM tickets').get().n, 2);
  assert.equal((await reopened.delivery.dispatch({ projectId: 'demo', goal: '新活', session: { mode: 'new' }, backlog: true })).ticketKey, 'DD-00003');
});

const pr = (number, fields = {}) => ({ repo: 'kylin/demo', number, title: 'work', headBranch: 'feature', state: 'open', mergedAt: null,
  url: 'https://github.com/kylin/demo/pull/' + number, ...fields });
async function inReview(t, goal = '修飞书配对') {
  const opened = await fixture(t);
  const work = await opened.delivery.dispatch({ projectId: 'demo', goal, session: { mode: 'new', tool: 'codex' } });
  opened.state.agent = async () => ({ text: '修好了，开了 PR。', sessionId: 'sess-pair' });
  assert.equal(await opened.delivery.next(), true);
  assert.equal(job(opened.state.storage, work.reportId).state, 'in_review');
  return { ...opened, work, key: work.ticketKey };
}

test('a restart after hand-back consumes pending owner notes exactly once', async t => {
  const { state, work, key } = await inReview(t);
  const note = '交回前追加的要求';
  state.storage.db.prepare('UPDATE engineering_delivery SET pending_notes=? WHERE report_id=?').run(JSON.stringify([note]), work.reportId);
  const restarted = await state.reopen();
  const merged = pr(66, { headBranch: key + '-a', state: 'merged', mergedAt: state.at });
  restarted.delivery.observePullRequests('demo', [merged]);
  assert.equal(job(state.storage, work.reportId).state, 'in_review', 'the merge must wait for the pending words');
  state.agent = async (_workspace, input) => {
    assert.ok(input.prompt.includes(note));
    return { text: '追加的要求已处理。', sessionId: 'sess-pair' };
  };
  assert.equal(await restarted.delivery.next(), true);
  assert.equal(job(state.storage, work.reportId).attempt, 2);
  assert.equal(job(state.storage, work.reportId).pending_notes, null);
  assert.equal(await restarted.delivery.next(), false);
  assert.equal(state.calls, 2);
});

test('a PR belongs to the ticket its branch name or title starts with; a key in the body is only a mention', () => {
  assert.deepEqual(linkedKey({ headBranch: 'DD-00002-fix-pairing', title: 'x' }), { key: 'DD-00002', source: 'branch' });
  assert.deepEqual(linkedKey({ headBranch: 'fix', title: '[DD-00002] 修复配对' }), { key: 'DD-00002', source: 'title' });
  assert.equal(linkedKey({ headBranch: 'fix-DD-00002', title: '修复 DD-00002' }), undefined);
  assert.equal(linkedKey({ headBranch: 'DD-000021', title: 'x' }).key, 'DD-000021');
  assert.deepEqual(parsePullRequests(JSON.stringify([{ number: 66, title: 'DD-00002 修复', headRefName: 'DD-00002-fix', state: 'MERGED',
    mergedAt: '2026-12-06T01:00:00Z', url: 'https://github.com/kylin/demo/pull/66' }])),
    [{ repo: 'kylin/demo', number: 66, title: 'DD-00002 修复', headBranch: 'DD-00002-fix', state: 'merged', mergedAt: Date.parse('2026-12-06T01:00:00Z'),
      closedAt: null, url: 'https://github.com/kylin/demo/pull/66' }]);
});

test('the ticket closes once every PR of this round has an outcome and one merged, and the secretary hears it once', async t => {
  const { state, delivery, work, key } = await inReview(t);
  const linked = delivery.observePullRequests('demo', [pr(66, { headBranch: key + '-pairing' }), pr(67, { title: key + ' 重连' }),
    pr(68, { title: '评审别人的 PR，Refs ' + key }), pr(69, { headBranch: 'DD-09999-other' })]);
  assert.deepEqual(linked, { linked: 2, changed: 0 }, 'only the branch and title prefixes link');
  delivery.observePullRequests('demo', [pr(66, { headBranch: key + '-pairing', state: 'merged', mergedAt: state.at + 1 })]);
  assert.equal(job(state.storage, work.reportId).state, 'in_review', 'one PR still open');
  delivery.observePullRequests('demo', [pr(67, { title: key + ' 重连', state: 'merged', mergedAt: state.at + 2 })]);
  const row = job(state.storage, work.reportId);
  assert.deepEqual([row.state, row.closed_by, row.relayed_at], ['done', 'pull_request', null]);
  const reports = state.storage.db.prepare("SELECT body FROM department_reports WHERE report_id LIKE 'merged-%'").all();
  assert.equal(reports.length, 1);
  assert.match(JSON.parse(reports[0].body).summary, new RegExp('PR #67、#66 已合并，工单 ' + key + ' 自动收尾'));
  assert.deepEqual(delivery.observePullRequests('demo', [pr(67, { title: key + ' 重连', state: 'merged', mergedAt: state.at + 2 })]), { linked: 0, changed: 0 },
    'the same observation again changes nothing');
  assert.deepEqual(delivery.pullRequests(key).map(item => [item.number, item.state]), [[67, 'merged'], [66, 'merged']]);
  // The ticket page: what was asked, the round and its hand-back, the merges and the automatic close, in order.
  const detail = delivery.ticketDetail(key);
  assert.deepEqual([detail.key, detail.title, detail.closedBy, detail.taskRef], [key, '修飞书配对', 'pull_request', 'ticket:' + key]);
  assert.deepEqual(detail.events.map(event => event.kind), ['request', 'status', 'start', 'handback', 'status', 'pull_request', 'pull_request']);
  assert.deepEqual(detail.pullRequests.map(item => item.number), [67, 66]);
  assert.equal(delivery.ticketDetail('DD-09999'), undefined);
});

test('PRs of another project or of the work before a reopen do not close the ticket', async t => {
  const { state, delivery, work, key } = await inReview(t);
  delivery.observePullRequests('other', [pr(70, { headBranch: key + '-x', state: 'merged', mergedAt: 1 })]);
  assert.equal(job(state.storage, work.reportId).state, 'in_review', 'a same-key PR outside the project repository is not linked');
  delivery.observePullRequests('demo', [pr(66, { headBranch: key + '-a', state: 'merged', mergedAt: 1 }), pr(65, { headBranch: key + '-b', state: 'closed' })]);
  assert.equal(job(state.storage, work.reportId).state, 'done');

  // Reopened: a new delivery generation; the old PRs, even one merging now, do not close it again.
  assert.equal(delivery.revise({ reportId: key, note: '飞书那个还有问题，再修' }).status, 'queued');
  assert.equal(delivery.tickets.get(key).generation, 2);
  state.agent = async () => ({ text: '又修了。', sessionId: 'sess-pair' });
  assert.equal(await delivery.next(), true);
  assert.equal(job(state.storage, work.reportId).closed_by, null);
  delivery.observePullRequests('demo', [pr(65, { headBranch: key + '-b', state: 'merged', mergedAt: 3 })]);
  assert.equal(job(state.storage, work.reportId).state, 'in_review');
  delivery.observePullRequests('demo', [pr(71, { headBranch: key + '-again', state: 'merged', mergedAt: state.at + 4 })]);
  assert.equal(job(state.storage, work.reportId).state, 'done');
});

test('a PR merged while an attempt runs closes the ticket only at the observation after it hands back, with nothing left open', async t => {
  const { state, delivery, work, key } = await inReview(t);
  delivery.observePullRequests('demo', [pr(66, { headBranch: key + '-a' })]);
  delivery.revise({ reportId: key, note: '把测试补全' });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  state.agent = async () => { await gate; return { text: '测试补全了，另开了 PR。', sessionId: 'sess-pair' }; };
  const running = delivery.next();
  for (let i = 0; i < 100 && job(state.storage, work.reportId).state !== 'running'; i++) await new Promise(resolve => setTimeout(resolve, 20));
  delivery.observePullRequests('demo', [pr(66, { headBranch: key + '-a', state: 'merged', mergedAt: state.at })]);
  assert.equal(job(state.storage, work.reportId).state, 'running');
  release();
  assert.equal(await running, true);
  assert.equal(job(state.storage, work.reportId).state, 'in_review', 'the PR this attempt opened has not been seen yet');
  delivery.observePullRequests('demo', [pr(73, { headBranch: key + '-tests' }), pr(66, { headBranch: key + '-a', state: 'merged', mergedAt: state.at })]);
  assert.equal(job(state.storage, work.reportId).state, 'in_review', 'the new PR is open');
  delivery.observePullRequests('demo', [pr(73, { headBranch: key + '-tests', state: 'merged', mergedAt: state.at + 1 })]);
  assert.equal(job(state.storage, work.reportId).state, 'done');
});

test('an observation with nothing new still closes a ticket whose PR merged while it ran', async t => {
  const { state, delivery, work, key } = await inReview(t);
  delivery.observePullRequests('demo', [pr(66, { headBranch: key + '-a' })]);
  state.storage.db.prepare("UPDATE engineering_delivery SET state='running' WHERE report_id=?").run(work.reportId);
  delivery.observePullRequests('demo', [pr(66, { headBranch: key + '-a', state: 'merged', mergedAt: state.at })]);
  state.storage.db.prepare("UPDATE engineering_delivery SET state='in_review' WHERE report_id=?").run(work.reportId);
  delivery.observePullRequests('demo', [pr(66, { headBranch: key + '-a', state: 'merged', mergedAt: state.at })]);
  assert.equal(job(state.storage, work.reportId).state, 'done');
});

test('an observed merge can finish a blocked ticket after a confirmed exit without a hand-back', async t => {
  const { state, delivery, work, key } = await inReview(t);
  const db = state.storage.db;
  // Persist the same state as an agent that exited without returning its final account.
  db.prepare("UPDATE engineering_delivery SET state='blocked',exit_confirmed=0 WHERE report_id=?").run(work.reportId);
  db.prepare("UPDATE engineering_delivery_attempts SET state='unknown' WHERE report_id=?").run(work.reportId);
  const merge = pr(67, { title: key + ' delivery', state: 'merged', mergedAt: state.at + 1 });
  delivery.observePullRequests('demo', [merge]);
  assert.equal(job(state.storage, work.reportId).state, 'blocked', 'the process may still be alive');

  db.prepare("UPDATE engineering_delivery SET exit_confirmed=1,pending_notes=? WHERE report_id=?")
    .run(JSON.stringify(['等下一轮处理']), work.reportId);
  delivery.observePullRequests('demo', [merge]);
  assert.equal(job(state.storage, work.reportId).state, 'blocked', 'pending owner notes still need delivery');

  db.prepare('UPDATE engineering_delivery SET pending_notes=NULL WHERE report_id=?').run(work.reportId);
  delivery.observePullRequests('demo', [merge], new Map());
  assert.equal(job(state.storage, work.reportId).state, 'blocked', 'the attempt must be eligible before the poll starts');
  const watcher = new TicketPullRequestWatcher(db, 'owner', delivery, async () => JSON.stringify([{
    number: merge.number, title: merge.title, headRefName: merge.headBranch, state: 'MERGED',
    mergedAt: new Date(merge.mergedAt).toISOString(), url: merge.url,
  }]), () => state.at);
  await watcher.next();
  const row = job(state.storage, work.reportId);
  assert.deepEqual([row.state, row.closed_by], ['done', 'pull_request']);
  assert.equal(delivery.board({}).find(card => card.key === key).status, 'done');
  const closed = delivery.ticketDetail(key).statusTimeline.at(-1);
  assert.deepEqual([closed.from, closed.to, closed.actor], ['blocked', 'done', 'system'], 'the close records the state it left');
});

test('an earlier merge does not settle a blocked later attempt without a hand-back', async t => {
  const { state, delivery, work, key } = await inReview(t);
  const db = state.storage.db;
  db.prepare("UPDATE engineering_delivery SET state='blocked',exit_confirmed=1 WHERE report_id=?").run(work.reportId);
  db.prepare("UPDATE engineering_delivery_attempts SET state='unknown' WHERE report_id=?").run(work.reportId);
  delivery.observePullRequests('demo', [pr(66, { title: key + ' delivery', state: 'merged', mergedAt: state.at - 1 })]);
  assert.equal(job(state.storage, work.reportId).state, 'blocked');
});

test('a PR first seen after a reopen that ended before it belongs to the earlier round', async t => {
  const { state, delivery, work, key } = await inReview(t);
  assert.ok(delivery.close({ reportId: key }));
  state.at += 10;
  assert.equal(delivery.revise({ reportId: key, note: '再修一下' }).status, 'queued');
  state.agent = async () => ({ text: '又修了。', sessionId: 'sess-pair' });
  assert.equal(await delivery.next(), true);
  delivery.observePullRequests('demo', [pr(66, { headBranch: key + '-a', state: 'merged', mergedAt: state.at - 5 }),
    pr(67, { headBranch: key + '-b', state: 'closed', closedAt: state.at - 5 })]);
  assert.equal(job(state.storage, work.reportId).state, 'in_review', 'the old merged PR does not close the new round');
  assert.deepEqual(delivery.pullRequests(key).map(item => [item.number, item.current]), [[67, false], [66, false]]);
  assert.equal(state.storage.db.prepare("SELECT count(*) AS n FROM department_reports WHERE report_id LIKE 'prclosed-%'").get().n, 0,
    'nor is the old closed one put to him');
});

test('a PR of the earlier round closing unmerged is not put to him', async t => {
  const { state, delivery, work, key } = await inReview(t);
  delivery.observePullRequests('demo', [pr(66, { headBranch: key + '-a', state: 'merged', mergedAt: state.at }), pr(67, { headBranch: key + '-b' })]);
  assert.ok(delivery.close({ reportId: key }));
  delivery.revise({ reportId: key, note: '再修一下' });
  delivery.observePullRequests('demo', [pr(67, { headBranch: key + '-b', state: 'closed', closedAt: state.at })]);
  assert.equal(state.storage.db.prepare("SELECT count(*) AS n FROM department_reports WHERE report_id LIKE 'prclosed-%'").get().n, 0);
  assert.notEqual(job(state.storage, work.reportId).state, 'done');
});

test('a PR opened and closed between two looks is put to him like one seen closing', async t => {
  const { state, delivery, key } = await inReview(t);
  delivery.observePullRequests('demo', [pr(66, { headBranch: key + '-a', state: 'closed', closedAt: state.at })]);
  const reports = state.storage.db.prepare("SELECT body FROM department_reports WHERE report_id LIKE 'prclosed-%'").all();
  assert.equal(reports.length, 1);
  assert.match(JSON.parse(reports[0].body).summary, /PR #66 关了没合并/);
});

test('a ticket of a project handed to another department is left as it is', async t => {
  const { state, delivery, work, key } = await inReview(t);
  state.storage.db.prepare("INSERT INTO project_department(owner_id,project_id,department) VALUES ('owner','demo','operations') ON CONFLICT DO UPDATE SET department='operations'").run();
  delivery.observePullRequests('demo', [pr(66, { headBranch: key + '-a', state: 'merged', mergedAt: state.at }),
    pr(67, { headBranch: key + '-b', state: 'closed', closedAt: state.at })]);
  assert.equal(job(state.storage, work.reportId).state, 'in_review');
});

test('the same PR number in two repositories of one ticket needs the repository named to unlink', async t => {
  const { delivery, key } = await inReview(t);
  delivery.observePullRequests('demo', [pr(7, { headBranch: key + '-a' }), pr(7, { repo: 'kylin/docs', headBranch: key + '-b',
    url: 'https://github.com/kylin/docs/pull/7' })]);
  assert.equal(delivery.unlinkPullRequest({ reportId: key, number: 7 }), 'ambiguous');
  assert.equal(delivery.unlinkPullRequest({ reportId: key, number: 7, repo: 'kylin/demo' }), true);
  assert.deepEqual(delivery.pullRequests(key).map(item => item.repo), ['kylin/docs']);
});

test('words an attempt already had are not sent again after it ends blocked', async t => {
  const { state, delivery, work, key } = await inReview(t);
  assert.equal(delivery.revise({ reportId: key, note: '把测试补全' }).status, 'queued');
  assert.equal(delivery.revise({ reportId: key, note: '顺便修重连' }).status, 'pending');
  const prompts = [];
  state.agent = async (_, { prompt }) => { prompts.push(prompt); return undefined; };
  assert.equal(await delivery.next(), true);
  assert.match(prompts[0], /顺便修重连/);
  const row = job(state.storage, work.reportId);
  assert.deepEqual([row.state, row.pending_notes], ['blocked', null], 'the blocked attempt had them');
  assert.equal(delivery.revise({ reportId: key, note: '凭据给你了' }).status, 'queued');
  assert.equal(await delivery.next(), true);
  assert.doesNotMatch(prompts[1], /顺便修重连/);
});

test('words still waiting or 先别收尾 keep the ticket open after its PRs merge', async t => {
  const { state, delivery, work, key } = await inReview(t);
  assert.ok(delivery.keepOpen({ reportId: key }));
  delivery.observePullRequests('demo', [pr(66, { headBranch: key + '-a', state: 'merged', mergedAt: 1 })]);
  assert.equal(job(state.storage, work.reportId).state, 'in_review');
  assert.ok(delivery.close({ reportId: key }), 'he closes it himself');

  // Reopening ends 先别收尾 for the new round.
  delivery.revise({ reportId: key, note: '再修一下' });
  assert.equal(delivery.tickets.get(key).keepOpen, false);
  state.storage.db.prepare("UPDATE engineering_delivery SET state='in_review',pending_notes=? WHERE report_id=?").run(JSON.stringify(['还有一句']), work.reportId);
  delivery.observePullRequests('demo', [pr(72, { headBranch: key + '-b', state: 'merged', mergedAt: 2 })]);
  assert.equal(job(state.storage, work.reportId).state, 'in_review', 'his words waiting for a next attempt keep it open');
});

test('a PR closed unmerged is put to the 老板 unless another replaced it; an unlinked PR never comes back', async t => {
  const { state, delivery, work, key } = await inReview(t);
  const asked = () => state.storage.db.prepare("SELECT body FROM department_reports WHERE report_id LIKE 'prclosed-%'").all().map(row => JSON.parse(row.body));
  delivery.observePullRequests('demo', [pr(66, { headBranch: key + '-a' }), pr(67, { headBranch: key + '-b' })]);
  delivery.observePullRequests('demo', [pr(66, { headBranch: key + '-a', state: 'closed' })]);
  assert.deepEqual(asked(), [], '#67 is still open');
  delivery.observePullRequests('demo', [pr(67, { headBranch: key + '-b', state: 'closed' })]);
  const [report] = asked();
  assert.deepEqual([report.kind, report.urgency], ['blocked', 'now']);
  assert.match(report.summary, new RegExp('PR #67 关了没合并，也没有替代的 PR。.*cancel ' + key));
  assert.equal(job(state.storage, work.reportId).state, 'in_review');

  // He says #68 is not this ticket's: taken off, and a later observation does not link it again.
  delivery.observePullRequests('demo', [pr(68, { headBranch: key + '-c' }), pr(69, { headBranch: key + '-d', state: 'merged', mergedAt: 1 })]);
  assert.equal(job(state.storage, work.reportId).state, 'in_review');
  assert.ok(delivery.unlinkPullRequest({ reportId: key, number: 68 }));
  assert.equal(job(state.storage, work.reportId).state, 'done', 'with #68 off, the merged #69 closes it');
  delivery.observePullRequests('demo', [pr(68, { headBranch: key + '-c', state: 'merged', mergedAt: 2 })]);
  assert.deepEqual(delivery.pullRequests(key).map(item => item.number), [69, 67, 66]);
});

test('reopening and closing a PR again records one new report, even in the same clock tick', async t => {
  const { state, delivery, key } = await inReview(t);
  const closed = pr(66, { headBranch: key + '-a', state: 'closed', closedAt: state.at });
  const open = { ...closed, state: 'open', closedAt: null };
  const observe = pull => delivery.observePullRequests('demo', [pull]);
  observe(open);
  observe(closed);
  observe(closed);
  observe(open);
  observe(closed);
  observe(closed);
  assert.equal(delivery.pullRequests(key)[0].state, 'closed');
  assert.equal(state.storage.db.prepare("SELECT count(*) AS n FROM department_reports WHERE report_id LIKE 'prclosed-%'").get().n, 2);
});

test('a GitHub query started before hand-back cannot settle the newly finished attempt', async t => {
  const { state, delivery, work, key } = await inReview(t);
  assert.equal(delivery.revise({ reportId: key, note: '加一项测试' }).status, 'queued');
  const listed = Promise.withResolvers();
  const started = Promise.withResolvers();
  const old = { number: 66, title: key + ' 旧交付', headRefName: key + '-old', state: 'MERGED',
    mergedAt: new Date(state.at).toISOString(), url: 'https://github.com/kylin/demo/pull/66' };
  const nextPull = { ...old, number: 67, state: 'OPEN', headRefName: key + '-new', mergedAt: null,
    url: 'https://github.com/kylin/demo/pull/67' };
  let queries = 0;
  const watcher = new TicketPullRequestWatcher(state.storage.db, 'owner', delivery, async () => {
    if (++queries === 1) { started.resolve(); return listed.promise; }
    return JSON.stringify([old, nextPull]);
  }, () => state.at);
  const polling = watcher.next();
  await started.promise;
  state.agent = async () => '测试补好了，另开了一个 PR。';
  assert.equal(await delivery.next(), true);
  listed.resolve(JSON.stringify([old]));
  await polling;
  assert.equal(job(state.storage, work.reportId).state, 'in_review');
  assert.equal(await watcher.next(), true, 'the new attempt triggers another read without waiting for the timer');
  assert.deepEqual(delivery.pullRequests(key).map(pull => pull.state), ['open', 'merged']);
  assert.equal(job(state.storage, work.reportId).state, 'in_review');
});

test('the project overview keeps its oldest open ticket alongside the latest fifty closed records', async t => {
  const { state, delivery, work, key } = await inReview(t);
  const db = state.storage.db;
  const insert = db.prepare(`INSERT INTO engineering_delivery(owner_id,report_id,project_id,project_version,goal,state)
    SELECT owner_id,?,project_id,project_version,goal,'done' FROM engineering_delivery WHERE report_id=?`);
  for (let n = 1; n <= 52; n++) insert.run('historical-' + n, work.reportId);
  const overview = delivery.overview('demo');
  assert.equal(overview.length, 51);
  assert.equal(overview.at(-1).ticketKey, key);
  assert.equal(overview[0].reportId, 'historical-52');
  assert.equal(overview.at(-2).reportId, 'historical-3');
});

test('the ticket board hides superseded, expired and deferred engineering proposals', async t => {
  const { state, delivery, g } = await fixture(t);
  assert.ok(await delivery.setup(scope));
  const report = g.departmentReports('owner', 0).at(-1);
  const db = state.storage.db;
  const originalTime = state.at;
  assert.equal(delivery.board({}).length, 1);
  state.at = report.decision.expiresAt;
  assert.deepEqual(delivery.board({}), []);
  state.at = originalTime;
  db.prepare('UPDATE department_reports SET superseded_at=? WHERE report_id=?').run(state.at, report.reportId);
  assert.deepEqual(delivery.board({}), []);
  db.prepare('UPDATE department_reports SET superseded_at=NULL WHERE report_id=?').run(report.reportId);
  assert.equal(g.command('owner', { version: 1, projectId: 'demo', expectedVersion: g.status('owner')[0].version,
    commandId: 'defer-proposal', type: 'RecordProjectDirective',
    payload: { kind: 'choose', sourceReportId: report.reportId, payload: { optionId: 'defer' } } }).verdict, 'allow');
  assert.equal(job(state.storage, report.reportId).state, 'offered');
  assert.deepEqual(delivery.board({}), []);
});

test('the watcher asks gh in each project with open tickets every few minutes and keeps observations when gh fails', async t => {
  const { state, delivery, repo, key } = await inReview(t);
  let clock = 0, fail = false;
  const calls = [];
  const gh = async (cwd, args) => {
    calls.push([cwd, args.slice(0, 4)]);
    if (fail) throw new Error('gh: not logged in');
    return JSON.stringify([{ number: 66, title: key + ' 修复', headRefName: key + '-pairing', state: 'OPEN', mergedAt: null,
      url: 'https://github.com/kylin/demo/pull/66' }]);
  };
  const watcher = new TicketPullRequestWatcher(state.storage.db, 'owner', delivery, gh, () => clock, 1000);
  assert.equal(await watcher.next(), true);
  assert.deepEqual(calls, [[repo, ['pr', 'list', '--state', 'all']]]);
  assert.equal(await watcher.next(), false, 'not again before the interval');
  clock = 1000; fail = true;
  assert.equal(await watcher.next(), false);
  assert.deepEqual(delivery.pullRequests(key).map(item => item.state), ['open'], 'a failed query marks nothing closed');
});

test('a failed lookup for an older PR does not erase successful observations', async t => {
  const { state, delivery, work, key } = await inReview(t);
  delivery.observePullRequests('demo', [pr(50, { headBranch: key + '-old', url: 'https://github.com/kylin/demo/pull/50' })]);
  const calls = [];
  let olderAvailable = false;
  const gh = async (_cwd, args) => {
    const number = args[1] === 'list' ? 51 : Number(args[2]);
    calls.push(number);
    if (number === 50 && !olderAvailable) throw new Error('fixture: cannot inspect older PR');
    const result = { number, title: key + ' fix', headRefName: key + '-fix', state: 'MERGED',
      mergedAt: new Date(state.at).toISOString(), url: 'https://github.com/kylin/demo/pull/' + number };
    return JSON.stringify(number === 51 ? [result] : result);
  };
  const watcher = new TicketPullRequestWatcher(state.storage.db, 'owner', delivery, gh, () => state.at, 1);
  assert.equal(await watcher.next(), true, 'the recent merge is observed despite the older lookup failure');
  assert.deepEqual(delivery.pullRequests(key).map(item => [item.number, item.state]), [[51, 'merged'], [50, 'open']]);
  assert.equal(job(state.storage, work.reportId).state, 'in_review', 'the unverified older PR still holds the ticket open');
  olderAvailable = true; state.at += 1;
  assert.equal(await watcher.next(), true);
  assert.deepEqual(calls, [51, 50, 51, 50]);
  assert.equal(job(state.storage, work.reportId).state, 'done');
  state.at += 1;
  assert.equal(await watcher.next(), false, 'the merged PRs do not deliver twice');
});

test('the watcher asks about a linked PR that fell out of the newest list, and looks soon after a hand-back', async t => {
  const { state, delivery, work, key } = await inReview(t);
  delivery.observePullRequests('demo', [pr(50, { headBranch: key + '-old', url: 'https://github.com/kylin/demo/pull/50' })]);
  const calls = [];
  const gh = async (cwd, args) => {
    calls.push(args.slice(0, 3).join(' '));
    if (args[1] === 'view') return JSON.stringify({ number: 50, title: 'x', headRefName: key + '-old', state: 'MERGED',
      mergedAt: new Date(state.at).toISOString(), closedAt: null, url: 'https://github.com/kylin/demo/pull/50' });
    return JSON.stringify([]);
  };
  const watcher = new TicketPullRequestWatcher(state.storage.db, 'owner', delivery, gh, () => state.at, 60 * 60_000);
  assert.equal(await watcher.next(), true);
  assert.deepEqual(calls, ['pr list --state', 'pr view 50']);
  assert.equal(job(state.storage, work.reportId).state, 'done');

  // Reopened and handed back again: the next look comes before the interval is up.
  delivery.revise({ reportId: key, note: '再修一下' });
  state.agent = async () => ({ text: '又修了。', sessionId: 'sess-pair' });
  state.at += 100;
  assert.equal(await delivery.next(), true);
  state.at += 1;
  calls.length = 0;
  await watcher.next();
  assert.deepEqual(calls, ['pr list --state']);
  calls.length = 0;
  await watcher.next();
  assert.deepEqual(calls, [], 'once per hand-back');
});

test('the 工单 board shows every department\'s tickets with the status their own records give them', async t => {
  const { state, delivery, g, work, key } = await inReview(t);
  const db = state.storage.db;
  await delivery.dispatch({ projectId: 'demo', goal: '先记下', session: { mode: 'new' }, backlog: true });
  db.prepare("INSERT INTO operations_drafts VALUES ('owner','demo','draft-1','report-1','topic-1','written','/tmp/d',?,?,NULL)").run(state.at + 5, state.at + 6);
  db.prepare("INSERT INTO operations_draft_jobs(owner_id,draft_id,stage,state,updated_at) VALUES ('owner','draft-1','write','running',?)").run(state.at + 5);
  g.departmentTransaction(() => delivery.tickets.indexDepartmentRecords());
  db.prepare("UPDATE operations_draft_jobs SET stage='review',state='complete',title='稿子一',updated_at=? WHERE draft_id='draft-1'").run(state.at + 7);
  delivery.observePullRequests('demo', [pr(66, { headBranch: key + '-a' })]);
  const cards = delivery.board({ drafts: [{ directiveId: 'draft-1', status: 'in_review', statusLabel: 'In Review', statusNote: '等你定' }] });
  assert.deepEqual(cards.map(card => [card.key, card.department, card.recordKind, card.status]),
    [['DD-00003', 'operations', 'draft', 'in_review'], ['DD-00002', 'engineering', 'engineering', 'backlog'], [key, 'engineering', 'engineering', 'in_review']]);
  assert.deepEqual(cards.find(card => card.key === key).pullRequests.map(pull => [pull.number, pull.state]), [[66, 'open']]);
  assert.equal(cards[0].title, '稿子一');
  assert.equal(delivery.board({}).some(card => card.recordKind === 'draft'), false, 'a draft without its status is left out');
  assert.equal(job(state.storage, work.reportId).ticket_key, key);
});

test('every ticket status move leaves one timestamped event with from/to, actor and reason', async t => {
  const { state, delivery, work, key } = await inReview(t);
  state.at += 1_000;
  assert.ok(delivery.park({ reportId: work.reportId }));
  state.at += 1_000;
  assert.deepEqual(delivery.start({ reportId: work.reportId }), { status: 'queued', reportId: work.reportId, attempt: 2 });
  state.at += 1_000;
  assert.equal(await delivery.next(), true);
  state.at += 1_000;
  assert.ok(delivery.close({ reportId: work.reportId }));

  const detail = delivery.ticketDetail(key);
  const timeline = detail.statusTimeline;
  assert.deepEqual(timeline.map(event => event.to),
    ['todo', 'in_progress', 'in_review', 'backlog', 'todo', 'in_progress', 'in_review', 'done']);
  assert.deepEqual(timeline.map(event => event.from),
    [null, 'todo', 'in_progress', 'in_review', 'backlog', 'todo', 'in_progress', 'in_review']);
  assert.equal(timeline[0].actor, 'secretary');
  assert.equal(timeline[1].actor, 'employee');
  assert.equal(timeline[3].actor, 'owner');
  assert.equal(timeline[3].reason, '先放着');
  assert.equal(timeline[7].actor, 'owner');
  assert.match(timeline[7].reason, /老板看过，完成/);
  assert.ok(timeline.every(event => event.at > 0));
  assert.deepEqual(timeline.map(event => event.id), [...timeline.map(event => event.id)].sort((a, b) => a - b),
    'the event ids preserve the order');
  assert.match(detail.detail, /做完了/, 'lastReport and its detail are still there');

  const statusAtClose = detail.events.filter(event => event.to === 'done');
  assert.equal(statusAtClose.length, 1, 'the closing appears once, not as a second account');
  assert.equal(statusAtClose[0].kind, 'status');
  assert.equal(detail.events.some(event => event.kind === 'closed'), false, 'the old computed closing is not repeated');
});

test('done closes a ticket from Backlog, Todo and In Progress, and stops a run still in flight', async t => {
  const { state, delivery } = await fixture(t);
  const bossWords = '有时候就是完成了，可能不在系统里完成了';
  // Backlog
  const parked = await delivery.dispatch({ projectId: 'demo', goal: '系统外做完了', session: { mode: 'new' }, backlog: true });
  assert.equal(job(state.storage, parked.reportId).state, 'backlog');
  assert.deepEqual(delivery.closeHints({ reportId: parked.ticketKey }), ['当前状态：Backlog', '还没关联 PR']);
  assert.equal(delivery.close({ reportId: parked.ticketKey, note: bossWords }), true);
  assert.equal(job(state.storage, parked.reportId).state, 'done');
  const parkedClose = delivery.ticketDetail(parked.ticketKey).statusTimeline.find(event => event.to === 'done');
  assert.equal(parkedClose.from, 'backlog');
  assert.equal(parkedClose.actor, 'owner');
  assert.match(parkedClose.reason, new RegExp(bossWords));

  // Todo (queued, before an attempt runs)
  const queued = await delivery.dispatch({ projectId: 'demo', goal: '排队时就说完成了', session: { mode: 'new' } });
  assert.equal(job(state.storage, queued.reportId).state, 'queued');
  assert.equal(delivery.close({ reportId: queued.ticketKey }), true);
  assert.equal(job(state.storage, queued.reportId).state, 'done');
  assert.equal(delivery.ticketDetail(queued.ticketKey).statusTimeline.find(event => event.to === 'done').from, 'todo');

  // In Progress: the agent is still working when he says it is done.
  const runningWork = await delivery.dispatch({ projectId: 'demo', goal: '跑着的时候完成了', session: { mode: 'new' } });
  let started;
  const startedAt = new Promise(resolve => { started = resolve; });
  let aborted = false;
  state.agent = (_workspace, input) => new Promise((_resolve, reject) => {
    started();
    input.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); });
  });
  state.at += 1_000;
  const running = delivery.next();
  await startedAt;
  assert.equal(job(state.storage, runningWork.reportId).state, 'running');
  const hints = delivery.closeHints({ reportId: runningWork.ticketKey });
  assert.match(hints.join('；'), /当前状态：In Progress/);
  assert.match(hints.join('；'), /还在跑/);
  state.at += 1_000;
  assert.equal(delivery.close({ reportId: runningWork.ticketKey, note: bossWords }), true);
  assert.equal(job(state.storage, runningWork.reportId).state, 'done');
  assert.equal(await running, true);
  assert.equal(aborted, true, 'the in-flight run is stopped, not left to hand back later');
  const runningClose = delivery.ticketDetail(runningWork.ticketKey).statusTimeline.find(event => event.to === 'done');
  assert.equal(runningClose.from, 'in_progress');
  assert.equal(runningClose.actor, 'owner');
  assert.match(runningClose.reason, new RegExp(bossWords));
});

test('done shows pending words and an open PR as information but still closes', async t => {
  const { state, delivery, work, key } = await inReview(t);
  state.storage.db.prepare('UPDATE engineering_delivery SET pending_notes=? WHERE report_id=?')
    .run(JSON.stringify(['再加一条日志']), work.reportId);
  delivery.observePullRequests('demo', [pr(90, { headBranch: key + '-a' })]);
  assert.deepEqual(delivery.closeHints({ reportId: work.reportId }),
    ['当前状态：In Review', '关联 PR #90 还没合并', '还有 1 条追加要求没处理：再加一条日志']);
  assert.equal(delivery.close({ reportId: work.reportId }), true);
  assert.equal(job(state.storage, work.reportId).state, 'done');
  assert.equal(job(state.storage, work.reportId).pending_notes, null);
  assert.match(delivery.ticketDetail(key).events.find(event => event.to === 'done').reason, /老板看过，完成/);
});

test('a merged PR closes once and a later done does not overwrite the owner decision', async t => {
  const { state, delivery, work, key } = await inReview(t);
  delivery.observePullRequests('demo', [pr(90, { headBranch: key + '-a', state: 'merged', mergedAt: state.at })]);
  const row = job(state.storage, work.reportId);
  assert.deepEqual([row.state, row.closed_by], ['done', 'pull_request']);
  const before = delivery.ticketDetail(key).statusTimeline.filter(event => event.to === 'done');
  assert.equal(before.length, 1);
  assert.equal(before[0].actor, 'system');
  assert.match(before[0].reason, /PR #90 已合并，自动收尾/);

  assert.equal(delivery.close({ reportId: work.reportId, note: '我再点一次完成' }), false);
  const after = delivery.ticketDetail(key).statusTimeline.filter(event => event.to === 'done');
  assert.equal(after.length, 1, 'the automatic closing is not written twice');
  assert.equal(after[0].id, before[0].id);
  assert.match(after[0].reason, /PR #90 已合并，自动收尾/);
});

test('closing a running ticket settles the aborted attempt as exited', async t => {
  const { state, delivery } = await fixture(t);
  const work = await delivery.dispatch({ projectId: 'demo', goal: '跑着时标完成', session: { mode: 'new' } });
  let started;
  const startedAt = new Promise(resolve => { started = resolve; });
  state.agent = (_workspace, input) => new Promise((_resolve, reject) => {
    started();
    input.signal.addEventListener('abort', () => reject(Object.assign(new Error('fixture local process closed'), { processExited:true })));
  });
  const running = delivery.next();
  await startedAt;
  assert.equal(delivery.close({ reportId: work.reportId }), true);
  assert.equal(await running, true);
  const row = job(state.storage, work.reportId);
  assert.deepEqual([row.state, row.exit_confirmed], ['done', 1]);
  const attempt = state.storage.db.prepare('SELECT state,finished_at FROM engineering_delivery_attempts WHERE owner_id=? AND report_id=? AND attempt=1')
    .get('owner', work.reportId);
  assert.equal(attempt.state, 'unknown');
  assert.ok(attempt.finished_at, 'the aborted attempt is not left running');
});

test('closing an interrupted ticket keeps its unregistered worker reconcilable', async t => {
  const opened = await fixture(t);
  const { state, repo } = opened;
  // A Perpetua-managed worktree: an agent-owned checkout is never cleaned by Perpetua, so it would not reach this guard.
  const work = await legacyDispatch(state, opened.delivery, { projectId: 'demo', goal: '重启后完成', session: { mode: 'new' } });
  // A worker that was running when the daemon stopped: the restart turns it into interrupted, with no controller.
  state.storage.db.prepare(`UPDATE engineering_delivery SET state='running',attempt_count=1,exit_confirmed=0,
    worker_pid=?,worktree=? WHERE report_id=?`).run(process.pid, repo, work.reportId);
  state.storage.db.prepare(`INSERT INTO engineering_delivery_attempts
    (owner_id,report_id,attempt,agent,session_id,context,state,started_at) VALUES ('owner',?,1,'codex','sess-old','{}','running',?)`)
    .run(work.reportId, state.at);
  const restarted = await state.reopen();
  const delivery = restarted.delivery;
  let row = job(state.storage, work.reportId);
  assert.equal(row.state, 'interrupted');
  assert.match(delivery.closeHints({ reportId: work.reportId }).join('；'),
    /重启后没登记的执行可能还在跑.*confirm-stopped/);
  assert.equal(delivery.close({ reportId: work.reportId }), true);
  row = job(state.storage, work.reportId);
  assert.deepEqual([row.state, row.exit_confirmed], ['done', 0], 'the worker was not registered in this process');

  let calls = 0;
  state.agent = async () => { calls++; return '不应被调用'; };
  assert.equal(await delivery.next(), false, 'the Done ticket is not started again');
  assert.equal(calls, 0);
  assert.equal(await delivery.cleanupWorktrees(), true);
  row = job(state.storage, work.reportId);
  assert.equal(row.worktree_removed_at, null, 'the worktree is kept while the worker is unconfirmed');
  assert.match(row.worktree_kept, /还没确认退出/);

  assert.equal(delivery.confirmStopped({ reportId: work.reportId, attempt: 1 }), true);
  row = job(state.storage, work.reportId);
  assert.deepEqual([row.state, row.exit_confirmed], ['done', 1], 'confirming settles the execution, not the Done status');
  const attempt = state.storage.db.prepare('SELECT state,finished_at FROM engineering_delivery_attempts WHERE owner_id=? AND report_id=? AND attempt=1')
    .get('owner', work.reportId);
  assert.equal(attempt.state, 'unknown');
  assert.ok(attempt.finished_at);
});

test('add after Done but before the aborted run settles reopens the ticket', async t => {
  const { state, delivery } = await fixture(t);
  const work = await delivery.dispatch({ projectId: 'demo', goal: '先标完成再追加', session: { mode: 'new' } });
  let started;
  const startedAt = new Promise(resolve => { started = resolve; });
  let releaseAbort;
  let calls = 0;
  state.agent = (_workspace, input) => {
    calls++;
    if (calls > 1) return { text: '按追加要求改好了。', sessionId: 'sess-next' };
    return new Promise((_resolve, reject) => {
      started();
      input.signal.addEventListener('abort', () => { releaseAbort = () => reject(new Error('aborted')); });
    });
  };
  const running = delivery.next();
  await startedAt;
  assert.equal(delivery.close({ reportId: work.reportId }), true);
  const reopened = delivery.revise({ reportId: work.reportId, note: '再补一条日志' });
  assert.equal(reopened.status, 'queued');
  let row = job(state.storage, work.reportId);
  assert.deepEqual([row.state, row.attempt, row.exit_confirmed], ['queued', 2, 0], 'the add reopens immediately');
  assert.equal(delivery.ticketDetail(work.ticketKey).generation, 2);

  releaseAbort();
  assert.equal(await running, true);
  assert.equal(await delivery.next(), true);
  row = job(state.storage, work.reportId);
  assert.deepEqual([row.state, row.attempt], ['in_review', 2]);
  assert.match(state.turns.at(-1).prompt, /再补一条日志/);
});
test('add after closing an unconfirmed interrupted ticket waits for confirm and then reopens', async t => {
  const { state, delivery } = await fixture(t);
  const work = await delivery.dispatch({ projectId: 'demo', goal: '重启后完成再追加', session: { mode: 'new' } });
  state.storage.db.prepare(`UPDATE engineering_delivery SET state='interrupted',attempt_count=1,exit_confirmed=0,
    worker_pid=? WHERE report_id=?`).run(process.pid, work.reportId);
  state.storage.db.prepare(`INSERT INTO engineering_delivery_attempts
    (owner_id,report_id,attempt,agent,session_id,context,state,started_at) VALUES ('owner',?,1,'codex','sess-old','{}','interrupted',?)`)
    .run(work.reportId, state.at);
  assert.equal(delivery.close({ reportId: work.reportId }), true);
  const added = delivery.revise({ reportId: work.reportId, note: '再补一条' });
  assert.equal(added.status, 'pending', 'the add waits while the old execution is unconfirmed');
  let row = job(state.storage, work.reportId);
  assert.deepEqual([row.state, row.attempt, row.worker_pid], ['done', 1, process.pid], 'the unconfirmed execution keeps its identity');
  assert.match(row.pending_notes, /再补一条/);
  assert.equal(delivery.ticketDetail(work.ticketKey).generation, 1);

  assert.equal(delivery.confirmStopped({ reportId: work.reportId, attempt: 1 }), true);
  row = job(state.storage, work.reportId);
  assert.deepEqual([row.state, row.exit_confirmed, row.attempt], ['queued', 0, 2], 'confirming reopens the deferred add');
  assert.equal(row.pending_notes, null);
  assert.equal(delivery.ticketDetail(work.ticketKey).generation, 2);

  state.agent = async () => '按追加要求改好了。';
  assert.equal(await delivery.next(), true);
  row = job(state.storage, work.reportId);
  assert.deepEqual([row.state, row.attempt], ['in_review', 2]);
  assert.match(state.turns.at(-1).prompt, /再补一条/);
});
test('a manual done from Backlog is not overwritten when its PR merges later', async t => {
  const { state, delivery } = await fixture(t);
  const work = await delivery.dispatch({ projectId: 'demo', goal: '系统外完成再补 PR', session: { mode: 'new' }, backlog: true });
  assert.equal(delivery.close({ reportId: work.reportId, note: '这件事早就做完了' }), true);
  const before = delivery.ticketDetail(work.ticketKey).statusTimeline.filter(event => event.to === 'done');
  assert.equal(before.length, 1);
  assert.equal(before[0].actor, 'owner');

  delivery.observePullRequests('demo', [pr(91, { headBranch: work.ticketKey + '-a', state: 'merged', mergedAt: state.at })]);
  const row = job(state.storage, work.reportId);
  assert.equal(row.state, 'done');
  assert.equal(row.closed_by, null, 'the merged PR does not claim the closing he made');
  const after = delivery.ticketDetail(work.ticketKey).statusTimeline.filter(event => event.to === 'done');
  assert.equal(after.length, 1, 'the timeline keeps one closing');
  assert.equal(after[0].id, before[0].id);
  assert.match(after[0].reason, /这件事早就做完了/);
});

test('a blocked hand-back carries the reason onto the timeline', async t => {
  const { state, delivery } = await fixture(t);
  const work = await delivery.dispatch({ projectId: 'demo', goal: '修同步', session: { mode: 'new' } });
  state.agent = async () => '缺数据库权限，没法继续。\n\n状态：blocked';
  state.at += 1_000;
  assert.equal(await delivery.next(), true);
  const detail = delivery.ticketDetail(work.ticketKey);
  const blocked = detail.statusTimeline.filter(event => event.to === 'blocked').at(-1);
  assert.equal(blocked.from, 'in_progress');
  assert.match(blocked.reason, /缺数据库权限/);
  const handback = detail.events.find(event => event.kind === 'handback' && event.to === 'blocked');
  assert.ok(handback, 'the hand-back itself shows the transition');
  assert.match(handback.reason, /缺数据库权限/);
  assert.equal(detail.events.some(event => event.to === 'blocked' && event.kind === 'status'), false,
    'the blocked status is attached to the hand-back instead of repeated beside it');
});

test('a merged PR writes the automatic close onto the timeline with the PR number', async t => {
  const { state, delivery, work, key } = await inReview(t);
  state.at += 5_000;
  delivery.observePullRequests('demo', [pr(66, { headBranch: key + '-a', state: 'merged', mergedAt: state.at })]);
  assert.equal(job(state.storage, work.reportId).state, 'done');
  const detail = delivery.ticketDetail(key);
  const closed = detail.statusTimeline.filter(event => event.to === 'done').at(-1);
  assert.equal(closed.actor, 'system');
  assert.equal(closed.prNumber, 66);
  assert.match(closed.reason, /PR #66 已合并，自动收尾/);
  const shown = detail.events.filter(event => event.to === 'done');
  assert.equal(shown.length, 1);
  assert.equal(shown[0].kind, 'status');
  assert.equal(detail.events.some(event => event.kind === 'closed'), false, 'no second wording for the same close');
});

test('keep-open and a later add are on the same timeline', async t => {
  const { state, delivery, work, key } = await inReview(t);
  assert.ok(delivery.keepOpen({ reportId: work.reportId }));
  state.at += 1_000;
  assert.deepEqual(delivery.revise({ reportId: work.reportId, note: '再补一条测试' }),
    { status: 'queued', reportId: work.reportId, attempt: 2 });
  const timeline = delivery.ticketDetail(key).statusTimeline;
  assert.ok(timeline.some(event => event.kind === 'keep_open' && event.reason === '先别收尾'));
  const reopened = timeline.find(event => event.to === 'todo' && event.reason.includes('再补一条测试'));
  assert.equal(reopened.actor, 'owner');
  assert.equal(reopened.attempt, 2);
});

test('history backfill reconstructs the known moves once, in order, without inventing a reason', async t => {
  const { state, delivery, work, key } = await inReview(t);
  state.at += 1_000;
  assert.ok(delivery.close({ reportId: work.reportId }));
  const db = state.storage.db;
  const before = db.prepare('SELECT count(*) AS n FROM ticket_status_events WHERE ticket_key=?').get(key).n;
  db.prepare('DELETE FROM ticket_status_events WHERE ticket_key=?').run(key);
  state.at += 10_000;
  const reopened = await state.reopen();
  const first = reopened.delivery.ticketDetail(key).statusTimeline;
  assert.ok(first.length >= 4, 'attempts, hand-back and close are reconstructed');
  assert.deepEqual(first.map(event => event.to), ['todo', 'in_progress', 'in_review', 'done']);
  assert.ok(first.every(event => event.backfilled), 'reconstructed rows are marked as backfilled');
  assert.deepEqual(first.map(event => event.at), [...first.map(event => event.at)].sort((a, b) => a - b));
  const keys = first.map(event => [event.from, event.to, event.at, event.attempt].join('|'));
  assert.equal(new Set(keys).size, keys.length, 'the same move is not written twice');
  const again = await state.reopen();
  assert.equal(again.delivery.ticketDetail(key).statusTimeline.length, first.length, 'a restart does not duplicate the backfill');
  assert.notEqual(before, 0);
});

test('history that cannot be dated is marked 历史缺失 instead of invented', async t => {
  const { state, delivery } = await fixture(t);
  const work = await delivery.dispatch({ projectId: 'demo', goal: '旧单没有过程记录', session: { mode: 'new' }, backlog: true });
  state.storage.db.prepare("UPDATE engineering_delivery SET state='done',finished_at=NULL WHERE report_id=?").run(work.reportId);
  state.storage.db.prepare('DELETE FROM ticket_status_events WHERE ticket_key=?').run(work.ticketKey);
  const reopened = await state.reopen();
  const timeline = reopened.delivery.ticketDetail(work.ticketKey).statusTimeline;
  const missing = timeline.filter(event => event.historyMissing);
  assert.ok(missing.length > 0, 'a gap is shown, not silently filled');
  assert.ok(missing.some(event => event.reason.includes('历史缺失')));
});

test('approving an offered ticket records Backlog → Todo', async t => {
  const { state, delivery } = await fixture(t);
  const work = await delivery.dispatch({ projectId: 'demo', goal: '等批准的单', session: { mode: 'new' }, backlog: true });
  const db = state.storage.db;
  db.prepare('DELETE FROM ticket_status_events WHERE ticket_key=?').run(work.ticketKey);
  db.prepare("UPDATE engineering_delivery SET state='offered' WHERE report_id=?").run(work.reportId);
  const version = Number(db.prepare("SELECT version FROM projects WHERE id='demo'").get().version);
  db.prepare('UPDATE engineering_delivery SET project_version=? WHERE report_id=?').run(version, work.reportId);
  assert.equal(delivery.authorize(work.reportId, version), true);
  const timeline = delivery.ticketDetail(work.ticketKey).statusTimeline;
  assert.deepEqual(timeline.map(event => [event.from, event.to, event.actor]), [['backlog', 'todo', 'owner']]);
});

test('saying 先别收尾 twice for one generation is one event', async t => {
  const { delivery, work, key } = await inReview(t);
  assert.ok(delivery.keepOpen({ reportId: work.reportId }));
  assert.ok(delivery.keepOpen({ reportId: work.reportId }));
  assert.equal(delivery.ticketDetail(key).statusTimeline.filter(event => event.kind === 'keep_open').length, 1);
});

test('a close long after the hand-back keeps the hand-back and his close as separate lines', async t => {
  const { state, delivery, work, key } = await inReview(t);
  state.at += 3_600_000;
  assert.ok(delivery.close({ reportId: work.reportId }));
  const events = delivery.ticketDetail(key).events;
  const handback = events.find(event => event.kind === 'handback');
  assert.deepEqual([handback.from, handback.to, handback.actor], ['in_progress', 'in_review', 'employee']);
  const closing = events.filter(event => event.to === 'done' || event.kind === 'closed');
  assert.equal(closing.length, 1, 'the close is shown once');
  assert.deepEqual([closing[0].kind, closing[0].actor], ['status', 'owner']);
  assert.ok(handback.at < closing[0].at, 'the hand-back keeps its own time');
  assert.equal(events.filter(event => event.to === 'in_review').length, 1, 'the review status is not repeated');
});

test('backfill of a reopened ticket uses the revision time and the current attempt\'s close', async t => {
  const { state, delivery, work, key } = await inReview(t);
  state.at += 1_000;
  assert.ok(delivery.close({ reportId: work.reportId }));
  state.at += 3_600_000;
  const revisedAt = state.at;
  assert.equal(delivery.revise({ reportId: work.reportId, note: '再补一条测试' }).attempt, 2);
  state.at += 1_000;
  assert.equal(await delivery.next(), true);
  state.at += 1_000;
  assert.ok(delivery.close({ reportId: work.reportId }));
  const closedAt = state.at;
  state.storage.db.prepare('DELETE FROM ticket_status_events WHERE ticket_key=?').run(key);
  const reopened = await state.reopen();
  const timeline = reopened.delivery.ticketDetail(key).statusTimeline;
  const requeued = timeline.find(event => event.from === 'done' && event.to === 'todo');
  assert.equal(requeued.at, revisedAt, 'the reopen is dated by his request, not the earlier hand-back');
  const last = timeline.at(-1);
  assert.deepEqual([last.to, last.at], ['done', closedAt], 'the ticket ends Done at the second close');
});

function committedRepo(repo, origin = join(repo, '..', 'origin.git')) {
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
    { encoding: 'utf8' }).trim();
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'HEAD');
  return git;
}

test('a closed ticket gives its worktree back once nothing in it would be lost, and gets it again when reopened', async t => {
  const { repo, state, delivery } = await fixture(t);
  const git = committedRepo(repo);
  const work = await legacyDispatch(state,delivery,{ projectId: 'demo', goal: 'Add notes', session: { mode: 'new', tool: 'codex' } });
  const tree = join(realpathSync(repo), '.worktrees', work.ticketKey);
  state.agent = async workspace => { await writeFile(join(workspace, 'notes.md'), 'draft'); return '写了一半。'; };
  assert.equal(await delivery.next(), true);
  assert.equal(await delivery.cleanupWorktrees(), false, 'an open ticket keeps its worktree');
  assert.ok(delivery.close({ reportId: work.reportId }));
  const row = () => job(state.storage, work.reportId);

  state.at += 61_000;
  assert.equal(await delivery.cleanupWorktrees(), true);
  assert.deepEqual([row().worktree_removed_at, row().worktree_kept], [null, '1 个文件没提交']);
  assert.ok(existsSync(tree));
  assert.deepEqual(delivery.projectSessions('demo').worktrees.map(item => [item.ticketKey, item.status, item.reason]),
    [[work.ticketKey, 'kept', '1 个文件没提交']]);

  git(tree, 'add', '-A');
  git(tree, 'commit', '-qm', 'notes');
  state.at += 61_000;
  assert.equal(await delivery.cleanupWorktrees(), false, 'a kept worktree is looked at again only after a while');
  state.at += 10 * 60_000;
  assert.equal(await delivery.cleanupWorktrees(), true);
  assert.equal(row().worktree_kept, '1 个提交还没推送');

  git(tree, 'push', '-q', 'origin', 'HEAD');
  state.at += 11 * 60_000;
  assert.equal(await delivery.cleanupWorktrees(), true);
  assert.ok(row().worktree_removed_at);
  assert.equal(existsSync(tree), false);
  assert.equal(git(repo, 'branch', '--list', work.branch), '', 'the local branch goes with it; origin still has it');
  assert.deepEqual(delivery.projectSessions('demo').worktrees, []);
  assert.match(delivery.ticketDetail(work.ticketKey).worktreeRemovedAt ? 'removed' : '', /removed/);

  // Reopened, the ticket gets its worktree back at the same path, on its branch from origin.
  assert.equal(delivery.revise({ reportId: work.reportId, note: '再补一段' }).attempt, 2);
  state.agent = async workspace => {
    assert.equal(workspace, tree);
    assert.equal(await readFile(join(workspace, 'notes.md'), 'utf8'), 'draft');
    return '补完了。';
  };
  assert.equal(await delivery.next(), true);
  assert.equal(row().state, 'in_review', 'the checks inside the agent passed');
  assert.equal(row().worktree_removed_at, null);
  assert.equal(git(tree, 'rev-parse', '--abbrev-ref', 'HEAD'), work.branch);
});

// The PR is squash-merged on the remote and its head branch deleted; the owner's local main stays behind.
function squashOnOrigin(repo, git, tree) {
  const origin = join(repo, '..', 'origin.git');
  const merge = join(repo, '..', 'merge');
  const branch = git(tree, 'rev-parse', '--abbrev-ref', 'HEAD');
  git(tree, 'push', '-q', 'origin', 'HEAD');
  execFileSync('git', ['clone', '-q', origin, merge]);
  git(merge, 'merge', '--squash', '-q', 'origin/' + branch);
  git(merge, 'commit', '-qm', 'squash');
  // The project's cached origin/<branch> is not pruned: the reopen has to notice the branch is gone.
  git(merge, 'push', '-q', 'origin', 'HEAD', ':' + branch);
}

test('a squash-merged ticket gives its worktree back; a commit made after the PR keeps it', async t => {
  const { repo, state, delivery } = await fixture(t);
  const git = committedRepo(repo);
  const work = await legacyDispatch(state,delivery,{ projectId: 'demo', goal: 'Add notes', session: { mode: 'new', tool: 'codex' } });
  const tree = join(realpathSync(repo), '.worktrees', work.ticketKey);
  state.agent = async workspace => {
    await writeFile(join(workspace, 'notes.md'), 'done');
    git(workspace, 'add', '-A');
    git(workspace, 'commit', '-qm', 'notes');
    return '开了 PR。';
  };
  assert.equal(await delivery.next(), true);
  squashOnOrigin(repo, git, tree);
  // One more local commit the PR never carried.
  await writeFile(join(tree, 'later.md'), 'not in the PR');
  git(tree, 'add', '-A');
  git(tree, 'commit', '-qm', 'later');
  state.storage.db.prepare("UPDATE engineering_delivery SET state='done',closed_by='pull_request' WHERE report_id=?").run(work.reportId);
  state.at += 61_000;
  assert.equal(await delivery.cleanupWorktrees(), true);
  assert.equal(job(state.storage, work.reportId).worktree_kept, '1 个提交还没推送', 'the later commit is not in the merged PR');
  assert.ok(existsSync(tree));

  git(tree, 'reset', '-q', '--hard', 'HEAD~1');
  state.at += 11 * 60_000;
  assert.equal(await delivery.cleanupWorktrees(), true);
  assert.ok(job(state.storage, work.reportId).worktree_removed_at, 'everything left is already on origin/main');
  assert.equal(existsSync(tree), false);

  // Reopened, it starts from origin's main, which has the merged work, not the stale local main nor the cached
  // pre-merge branch.
  assert.equal(git(repo, 'branch', '--list', work.branch), '');
  assert.ok(git(repo, 'rev-parse', '--verify', '-q', 'refs/remotes/origin/' + work.branch), 'the stale ref is still cached');
  delivery.revise({ reportId: work.reportId, note: '再改一点' });
  let seen;
  state.agent = async workspace => {
    seen = { workspace, notes: await readFile(join(workspace, 'notes.md'), 'utf8'), head: git(workspace, 'rev-parse', 'HEAD') };
    return '改好了。';
  };
  assert.equal(await delivery.next(), true);
  assert.deepEqual(seen, { workspace: tree, notes: 'done',
    head: git(repo, 'rev-parse', 'origin/' + git(repo, 'symbolic-ref', '--short', 'HEAD')) }, 'the new round starts on origin\'s default branch');
});

test('a ticket reopened while its worktree is being checked keeps the worktree', async t => {
  const { repo, state, delivery } = await fixture(t);
  committedRepo(repo);
  const work = await legacyDispatch(state,delivery,{ projectId: 'demo', goal: 'Add notes', session: { mode: 'new', tool: 'codex' } });
  const tree = join(realpathSync(repo), '.worktrees', work.ticketKey);
  state.agent = async () => '看过了，没改东西。';
  assert.equal(await delivery.next(), true);
  assert.ok(delivery.close({ reportId: work.reportId }));
  state.at += 61_000;
  const cleaning = delivery.cleanupWorktrees();
  assert.equal(delivery.revise({ reportId: work.reportId, note: '还要改' }).attempt, 2);
  assert.equal(await delivery.next(), false, 'the reopened ticket waits while its worktree is being looked at');
  await cleaning;
  assert.ok(existsSync(tree));
  assert.equal(job(state.storage, work.reportId).worktree_removed_at, null);
  state.agent = async workspace => { assert.equal(workspace, tree); return '改好了。'; };
  assert.equal(await delivery.next(), true);
  assert.equal(job(state.storage, work.reportId).state, 'in_review', 'the round ran in the kept worktree');
});

test('a worktree an editorial handoff still reads is kept', async t => {
  const { repo, state, delivery } = await fixture(t);
  committedRepo(repo);
  const work = await legacyDispatch(state,delivery,{ projectId: 'demo', goal: 'Add notes', session: { mode: 'new', tool: 'codex' } });
  state.agent = async () => '做好了。';
  assert.equal(await delivery.next(), true);
  const goal = JSON.parse(job(state.storage, work.reportId).goal);
  state.storage.db.prepare("UPDATE engineering_delivery SET state='done',goal=? WHERE report_id=?")
    .run(JSON.stringify({ ...goal, editorial: { projectId: 'demo' } }), work.reportId);
  state.at += 61_000;
  assert.equal(await delivery.cleanupWorktrees(), true);
  assert.equal(job(state.storage, work.reportId).worktree_kept, '编辑部写稿还要用这份改动');
});

test('a project that is not a Git repository runs its tickets in the project directory, one at a time', async t => {
  const { repo, state, delivery } = await fixture(t);
  const work = await legacyDispatch(state,delivery,{ projectId: 'demo', goal: '整理笔记', session: { mode: 'new' } });
  assert.match(state.storage.db.prepare('SELECT body FROM department_reports WHERE report_id=?').get(work.reportId).body,
    /不是 Git 仓库根目录，在主目录排队做/);
  state.agent = async workspace => { assert.equal(workspace, repo); return '整理好了。'; };
  assert.equal(await delivery.next(), true);
  assert.equal(job(state.storage, work.reportId).worktree, null);
  assert.equal(existsSync(join(repo, '.worktrees')), false);
});

test('a reopened ticket comes back on the branch its agent actually delivered on', async t => {
  const { repo, state, delivery } = await fixture(t);
  const git = committedRepo(repo);
  const work = await legacyDispatch(state,delivery,{ projectId: 'demo', goal: 'Add notes', session: { mode: 'new', tool: 'codex' } });
  const tree = join(realpathSync(repo), '.worktrees', work.ticketKey);
  state.agent = async workspace => {
    git(workspace, 'checkout', '-qb', 'actual-work');
    await writeFile(join(workspace, 'notes.md'), 'delivered');
    git(workspace, 'add', '-A');
    git(workspace, 'commit', '-qm', 'notes');
    git(workspace, 'push', '-q', 'origin', 'actual-work');
    return '在 actual-work 分支上开了 PR。';
  };
  assert.equal(await delivery.next(), true);
  assert.ok(delivery.close({ reportId: work.reportId }));
  state.at += 61_000;
  assert.equal(await delivery.cleanupWorktrees(), true);
  assert.equal(existsSync(tree), false);
  assert.equal(job(state.storage, work.reportId).worktree_branch, 'actual-work');

  delivery.revise({ reportId: work.reportId, note: '再改一点' });
  let seen;
  state.agent = async workspace => {
    seen = { branch: git(workspace, 'rev-parse', '--abbrev-ref', 'HEAD'), notes: await readFile(join(workspace, 'notes.md'), 'utf8') };
    return '改好了。';
  };
  assert.equal(await delivery.next(), true);
  assert.deepEqual(seen, { branch: 'actual-work', notes: 'delivered' });
});

test('work pushed only to another remote comes back when the ticket is reopened', async t => {
  const { repo, state, delivery } = await fixture(t);
  const git = committedRepo(repo);
  const fork = join(repo, '..', 'fork.git');
  execFileSync('git', ['init', '-q', '--bare', fork]);
  git(repo, 'remote', 'add', 'fork', fork);
  const work = await legacyDispatch(state,delivery,{ projectId: 'demo', goal: 'Add notes', session: { mode: 'new', tool: 'codex' } });
  const tree = join(realpathSync(repo), '.worktrees', work.ticketKey);
  state.agent = async workspace => {
    await writeFile(join(workspace, 'notes.md'), 'on the fork');
    git(workspace, 'add', '-A');
    git(workspace, 'commit', '-qm', 'notes');
    git(workspace, 'push', '-q', 'fork', 'HEAD');
    return '推到 fork 了。';
  };
  assert.equal(await delivery.next(), true);
  assert.ok(delivery.close({ reportId: work.reportId }));
  state.at += 61_000;
  assert.equal(await delivery.cleanupWorktrees(), true);
  assert.equal(existsSync(tree), false);

  delivery.revise({ reportId: work.reportId, note: '再改一点' });
  let seen;
  state.agent = async workspace => { seen = await readFile(join(workspace, 'notes.md'), 'utf8').catch(() => 'missing'); return '改好了。'; };
  assert.equal(await delivery.next(), true);
  assert.equal(seen, 'on the fork');
});

test('kept worktrees take turns with newly closed tickets instead of filling every cleanup pass', async t => {
  const { state, delivery } = await fixture(t);
  const db = state.storage.db;
  const tickets = [];
  for (let n = 0; n < 21; n++) tickets.push(await legacyDispatch(state,delivery,{ projectId: 'demo', goal: '单 ' + n, session: { mode: 'new' }, backlog: true }));
  // The 20 oldest are kept for 编辑部 and were looked at long ago; the newest has never been looked at.
  for (const [n, work] of tickets.entries()) {
    const goal = JSON.parse(db.prepare('SELECT goal FROM engineering_delivery WHERE report_id=?').get(work.reportId).goal);
    db.prepare(`UPDATE engineering_delivery SET state='done',worktree=?,goal=?,worktree_checked_at=? WHERE report_id=?`)
      .run(join(tmpdir(), 'gone-' + work.reportId), JSON.stringify(n < 20 ? { ...goal, editorial: { projectId: 'demo' } } : goal),
        n < 20 ? state.at - 3_600_000 : null, work.reportId);
  }
  state.at += 61_000;
  assert.equal(await delivery.cleanupWorktrees(), true);
  assert.ok(job(state.storage, tickets[20].reportId).worktree_removed_at, 'the never-checked ticket goes first');
});

test('a reopen restores the delivered commit when origin only has an older copy of the branch', async t => {
  const { repo, state, delivery } = await fixture(t);
  const git = committedRepo(repo);
  const fork = join(repo, '..', 'fork.git');
  execFileSync('git', ['init', '-q', '--bare', fork]);
  git(repo, 'remote', 'add', 'fork', fork);
  const work = await legacyDispatch(state,delivery,{ projectId: 'demo', goal: 'Add notes', session: { mode: 'new', tool: 'codex' } });
  state.agent = async workspace => {
    await writeFile(join(workspace, 'notes.md'), 'first');
    git(workspace, 'add', '-A');
    git(workspace, 'commit', '-qm', 'first');
    git(workspace, 'push', '-q', 'origin', 'HEAD');
    await writeFile(join(workspace, 'notes.md'), 'latest');
    git(workspace, 'commit', '-qam', 'latest');
    git(workspace, 'push', '-q', 'fork', 'HEAD');
    return '最新的在 fork。';
  };
  assert.equal(await delivery.next(), true);
  assert.ok(delivery.close({ reportId: work.reportId }));
  state.at += 61_000;
  assert.equal(await delivery.cleanupWorktrees(), true);
  assert.ok(job(state.storage, work.reportId).worktree_removed_at);

  delivery.revise({ reportId: work.reportId, note: '再改一点' });
  let seen;
  state.agent = async workspace => { seen = await readFile(join(workspace, 'notes.md'), 'utf8').catch(() => 'missing'); return '改好了。'; };
  assert.equal(await delivery.next(), true);
  assert.equal(seen, 'latest');
});

test('a worktree another ticket resumed in is kept even after both tickets close', async t => {
  const { repo, state, delivery } = await fixture(t);
  committedRepo(repo);
  const first = await legacyDispatch(state,delivery,{ projectId: 'demo', goal: 'Add notes', session: { mode: 'new', tool: 'codex' } });
  state.agent = async () => '做好了。';
  assert.equal(await delivery.next(), true);
  const tree = job(state.storage, first.reportId).worktree;
  const second = await legacyDispatch(state,delivery,{ projectId: 'demo', goal: '接着改', session: { mode: 'new' }, backlog: true });
  const db = state.storage.db;
  const goal = JSON.parse(job(state.storage, second.reportId).goal);
  db.prepare("UPDATE engineering_delivery SET goal=?,state='done' WHERE report_id=?")
    .run(JSON.stringify({ ...goal, checkout: tree }), second.reportId);
  db.prepare("UPDATE engineering_delivery SET state='done' WHERE report_id=?").run(first.reportId);
  state.at += 61_000;
  assert.equal(await delivery.cleanupWorktrees(), true);
  assert.equal(job(state.storage, first.reportId).worktree_kept, '另一张单也在用');
  assert.ok(existsSync(tree));
});

// Starts the first queued ticket and holds its agent open, then reports whether a second ticket starts beside it.
async function runsBeside(state, delivery) {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const before = state.calls;
  state.agent = async () => { if (state.calls === before + 1) await held; return '做完了。'; };
  const first = delivery.next();
  while (state.calls < before + 1) await new Promise(resolve => setImmediate(resolve));
  // A second invocation while the first is still held means both tickets ran at once.
  const second = await delivery.next();
  const beside = second && state.calls === before + 2;
  release();
  await first;
  return beside;
}

test('tickets of different projects run side by side', async t => {
  const { repo, state, g, delivery } = await fixture(t);
  committedRepo(repo);
  const other = join(repo, '..', 'other');
  await mkdir(other);
  execFileSync('git', ['-C', other, 'init', '-q']);
  await writeFile(join(other, 'value.mjs'), 'export default 1;');
  committedRepo(other, join(other, '..', 'other-origin.git'));
  g.command('owner', { version: 1, projectId: 'other', type: 'CreateProject', commandId: 'create-other', payload: { title: 'other', workspace: other } });
  state.storage.db.prepare("UPDATE projects SET state='active' WHERE id='other'").run();
  assert.equal((await delivery.dispatch({ projectId: 'demo', goal: '改 demo', session: { mode: 'new', tool: 'codex' } })).status, 'queued');
  assert.equal((await delivery.dispatch({ projectId: 'other', goal: '改 other', session: { mode: 'new', tool: 'claude' } })).status, 'queued');
  assert.equal(await runsBeside(state, delivery), true);
});

test('tickets of one project wait for each other unless same-project parallel work is on', async t => {
  const { repo, state, delivery } = await fixture(t);
  committedRepo(repo);
  for (const [goal, tool] of [['第一件', 'codex'], ['第二件', 'claude']])
    await delivery.dispatch({ projectId: 'demo', goal, session: { mode: 'new', tool } });
  assert.equal(await runsBeside(state, delivery), false, 'both may use the project checkout');

  const on = await fixture(t);
  committedRepo(on.repo);
  setEngineeringSettings(on.state.storage.db, 'owner', { parallelWorktrees: true });
  const works = [];
  for (const [goal, tool] of [['第一件', 'codex'], ['第二件', 'claude']])
    works.push(await on.delivery.dispatch({ projectId: 'demo', goal, session: { mode: 'new', tool } }));
  for (const work of works) {
    assert.equal(JSON.parse(job(on.state.storage, work.reportId).goal).agentCheckout, 'required');
    assert.match(on.state.storage.db.prepare('SELECT body FROM department_reports WHERE report_id=?').get(work.reportId).body, /同项目并行/);
  }
  assert.equal(await runsBeside(on.state, on.delivery), true, 'each ticket has its own worktree');
});

test('same-project parallel work leaves the project checkout and resumed sessions alone', async t => {
  const { repo, state, delivery } = await fixture(t);
  committedRepo(repo);
  setEngineeringSettings(state.storage.db, 'owner', { parallelWorktrees: true });
  const main = await delivery.dispatch({ projectId: 'demo', goal: '在主目录改', workspace: 'main', session: { mode: 'new' } });
  assert.equal(JSON.parse(job(state.storage, main.reportId).goal).agentCheckout, 'main');
  state.workspaces = [discovered(repo, [{ tool: 'codex', sessionId: 'old-session', path: repo }])];
  const resumed = await delivery.dispatch({ projectId: 'demo', goal: '接着旧会话', session: { mode: 'resume', tool: 'codex', sessionId: 'old-session' } });
  assert.equal(JSON.parse(job(state.storage, resumed.reportId).goal).agentCheckout, 'optional');
  setEngineeringSettings(state.storage.db, 'owner', { parallelWorktrees: false });
  const off = await delivery.dispatch({ projectId: 'demo', goal: '关掉之后', session: { mode: 'new' } });
  assert.equal(JSON.parse(job(state.storage, off.reportId).goal).agentCheckout, 'optional');
});

// Starts queued tickets one by one with every agent held open, and returns how many ran at once.
async function runningAtOnce(state, delivery, tries) {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const before = state.calls;
  state.agent = async () => { await held; return '做完了。'; };
  const runs = [];
  for (let n = 0; n < tries; n++) {
    let ended = false;
    const run = delivery.next().finally(() => { ended = true; });
    runs.push(run);
    // Either this call started an agent, or it returned without starting one.
    while (state.calls < before + n + 1 && !ended) await new Promise(resolve => setImmediate(resolve));
  }
  const count = state.calls - before;
  release();
  await Promise.all(runs);
  return count;
}

test('the Owner sets how many tickets run at once across projects', async t => {
  const { repo, state, delivery } = await fixture(t);
  committedRepo(repo);
  assert.deepEqual(engineeringSettings(state.storage.db, 'owner'), { parallelWorktrees: false, maxRunning: 2, maxRunningLimit: 8 });
  setEngineeringSettings(state.storage.db, 'owner', { parallelWorktrees: true, maxRunning: 3 });
  // Count engineering slots independently of the shared Codex provider slot.
  for (const [goal, tool] of [['一', 'codex'], ['二', 'claude'], ['三', 'dsh'], ['四', 'codex']])
    await delivery.dispatch({ projectId: 'demo', goal, session: { mode: 'new', tool } });
  assert.equal(await runningAtOnce(state, delivery, 4), 3, 'three run, the fourth waits');

  setEngineeringSettings(state.storage.db, 'owner', { maxRunning: 1 });
  assert.deepEqual(engineeringSettings(state.storage.db, 'owner'), { parallelWorktrees: true, maxRunning: 1, maxRunningLimit: 8 },
    'changing one setting keeps the other');
  for (const goal of ['五', '六']) await delivery.dispatch({ projectId: 'demo', goal, session: { mode: 'new' } });
  assert.equal(await runningAtOnce(state, delivery, 3), 1, 'one at a time');
  assert.throws(() => setEngineeringSettings(state.storage.db, 'owner', { maxRunning: 9 }), /max_running_out_of_range/);
  assert.throws(() => setEngineeringSettings(state.storage.db, 'owner', { maxRunning: 0 }), /max_running_out_of_range/);
});

test('required isolation without DSH Desktop runs in the ticket worktree Perpetua allocates, and resumes there', async t => {
  const { repo, state, delivery } = await fixture(t);
  committedRepo(repo);
  const work = await delivery.dispatch({ projectId: 'demo', goal: 'Add notes', workspace: 'worktree', session: { mode: 'new', tool: 'codex' } });
  const tree = join(realpathSync(repo), '.worktrees', work.ticketKey);
  const seen = [];
  state.agent = async workspace => { seen.push(workspace); return '做完了。'; };
  assert.equal(await delivery.next(), true);
  let saved = job(state.storage, work.reportId);
  assert.equal(saved.state, 'in_review', saved.detail);
  const goal = JSON.parse(saved.goal);
  assert.equal(goal.agentCheckout, undefined, 'it becomes an ordinary ticket worktree');
  assert.equal(goal.ticketWorkspace, true);
  assert.match(goal.branch, new RegExp('^' + work.ticketKey + '-'));
  assert.equal(saved.worktree, tree);
  assert.deepEqual(seen, [tree], 'the agent starts inside the worktree');
  assert.doesNotMatch(state.lastRun.prompt, /执行目录/, 'no receipt is needed for a worktree Perpetua made');

  assert.equal(delivery.revise({ reportId: work.reportId, note: '再改一点' }).status, 'queued');
  assert.equal(await delivery.next(), true);
  assert.deepEqual(seen, [tree, tree], 'the next turn runs in the same worktree');
});

test('a worker beyond the current limit stays idle, and an explicit local slot count caps the setting', async t => {
  const { repo, state, delivery } = await fixture(t);
  committedRepo(repo);
  await delivery.dispatch({ projectId: 'demo', goal: '一', session: { mode: 'new' } });
  let calls = 0;
  state.agent = async () => { calls++; return '做完了。'; };
  assert.equal(await delivery.next(undefined, 2), false, 'slot 2 is beyond the default of two');
  assert.equal(calls, 0);
  assert.equal(await delivery.next(undefined, 1), true);
  assert.equal(calls, 1);

  const capped = await fixture(t);
  setEngineeringSettings(capped.state.storage.db, 'owner', { maxRunning: 5 });
  const limited = new EngineeringDelivery(capped.state.storage.db, capped.g, 'owner', kind => ({ kind, bin: 'fixture-' + kind }),
    async () => {}, async () => '', () => capped.state.at, { maxRunningCap: 1 });
  assert.equal(limited.maxRunning(), 1);
  assert.equal(capped.delivery.maxRunning(), 5);
});

test('same-project parallel work also isolates approved project work', async t => {
  const { repo, state, delivery, g, patrol } = await fixture(t);
  committedRepo(repo);
  setEngineeringSettings(state.storage.db, 'owner', { parallelWorktrees: true });
  const employeeId = delivery.team.save({ name: '小林', department: 'engineering', runtime: 'codex', instructions: '先复现再修改' });
  const approved = await approve(g, patrol, { ...scope, employeeId }, delivery);
  assert.equal(JSON.parse(job(state.storage, approved).goal).agentCheckout, 'required');
});

test('an agent that creates its own worktree without reporting it is named in the account', async t => {
  const { repo, state, delivery } = await fixture(t);
  const git = committedRepo(repo);
  const work = await delivery.dispatch({ projectId: 'demo', goal: '自己开树', session: { mode: 'new' } });
  const own = join(repo, '..', 'own-tree');
  state.agent = async () => { git(repo, 'worktree', 'add', '-q', '-b', 'own', own); return '在自己的 worktree 里改好了。'; };
  assert.equal(await delivery.next(), true);
  assert.match(job(state.storage, work.reportId).detail, /Agent 新建了 worktree .*own-tree，但没写执行目录/);

  const quiet = await delivery.dispatch({ projectId: 'demo', goal: '主目录小改', session: { mode: 'new' } });
  state.agent = async () => '改好了。';
  assert.equal(await delivery.next(), true);
  assert.doesNotMatch(job(state.storage, quiet.reportId).detail, /没写执行目录/, 'no note when nothing new appeared');
});

test('an isolated ticket already running is not proposed again once its worktree is recorded', async t => {
  const { repo, state, delivery, g, patrol } = await fixture(t);
  committedRepo(repo);
  setEngineeringSettings(state.storage.db, 'owner', { parallelWorktrees: true });
  const employeeId = delivery.team.save({ name: '小林', department: 'engineering', runtime: 'codex', instructions: '先复现再修改' });
  const approved = await approve(g, patrol, { ...scope, employeeId }, delivery);
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const running = new Promise(resolve => { started = resolve; });
  state.agent = async () => { started(); await gate; return '做完了。'; };
  const turn = delivery.next();
  await running;
  try {
    assert.equal(JSON.parse(job(state.storage, approved).goal).agentCheckout, undefined, 'dispatch recorded where it runs');
    const before = g.departmentReports('owner', 0).length;
    assert.ok(await delivery.setup({ ...scope, employeeId }));
    assert.equal(g.departmentReports('owner', 0).length, before, 'the same work is not proposed twice');
  } finally {
    release();
    await turn;
  }
});

test('a worktree that appears while another ticket of the project runs is not blamed on this one', async t => {
  const { repo, state, delivery } = await fixture(t);
  const git = committedRepo(repo);
  const other = await delivery.dispatch({ projectId: 'demo', goal: '另一张', session: { mode: 'new' } });
  state.storage.db.prepare("UPDATE engineering_delivery SET state='running' WHERE report_id=?").run(other.reportId);
  const work = await delivery.dispatch({ projectId: 'demo', goal: '自己开树', session: { mode: 'new' } });
  const own = join(repo, '..', 'sibling-tree');
  state.agent = async () => { git(repo, 'worktree', 'add', '-q', '-b', 'sibling', own); return '改好了。'; };
  assert.equal(await delivery.next(), true);
  assert.doesNotMatch(job(state.storage, work.reportId).detail, /没写执行目录/);
});

test('a database whose engineering settings already have max_running still opens', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perpetua-settings-migration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'employee.sqlite');
  const migrations = await historicalMigrations();
  const last = migrations.length;
  const columnVersion = migrations.findIndex(sql => sql.includes('ADD COLUMN max_running')) + 1;
  assert.ok(columnVersion > 1);
  // Build the actual historical prefix, not the current schema with only its last ledger row deleted.
  const preview = await historicalDatabase(path, columnVersion - 1);
  preview.exec('ALTER TABLE engineering_settings ADD COLUMN max_running INTEGER NOT NULL DEFAULT 2 CHECK(max_running BETWEEN 1 AND 8)');
  preview.close();
  const storage = await Storage.open(path);
  t.after(() => storage.close());
  assert.equal(Number(storage.db.prepare('SELECT max(version) AS v FROM schema_migrations').get().v), last);
  setEngineeringSettings(storage.db, 'owner', { maxRunning: 3 });
});

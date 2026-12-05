import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdtemp, readFile, writeFile, rm, mkdir, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from '../dist/core/storage.js';
import { Governance } from '../dist/core/governance.js';
import { EngineeringDelivery, engineeringScope, runDeliveryAgent } from '../dist/core/engineering-delivery.js';
import { EngineeringPatrol } from '../dist/core/engineering.js';
import { departmentCall, DepartmentUnavailable, setCallLimit } from '../dist/core/resource-budget.js';

const checkSource = "import test from 'node:test'; import assert from 'node:assert/strict'; import value from './value.mjs'; test('value',()=>assert.equal(value,1));";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'perpetua-delivery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  await mkdir(repo);
  execFileSync('git', ['-C', repo, 'init', '-q']);
  await writeFile(join(repo, 'value.mjs'), 'export default 0;');
  await writeFile(join(repo, 'value.test.mjs'), checkSource);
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
        if (workspace !== repo) assert.ok(workspace.startsWith(realpathSync(path) + '.worktrees/'));
        state.turns.push({ agent, prompt, turn });
        record('{"type":"turn.completed","usage":{"input_tokens":17,"output_tokens":8}}');
        return state.agent(workspace, { agent, prompt, signal, turn });
      }, undefined, now, { discover: async () => state.workspaces, agentFor: kind => state.available[kind]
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

const scope = { projectId: 'demo', goal: 'value must be 1', check: 'value.test.mjs' };
const job = (storage, id) => storage.db.prepare('SELECT * FROM engineering_delivery WHERE report_id=?').get(id);
const finite = (state, maxAttempts = 3) => ({ ...scope, continuation: { maxAttempts, expiresAt: state.at + 86_400_000 } });
const discovered = (repo, sessions) => ({ workspace: repo, title: 'demo', lastActiveAt: null, sources: [], git: null, sessions });

test('the scope names a goal and an optional acceptance test, not a list of files', () => {
  assert.ok(engineeringScope.safeParse({ projectId: 'demo', goal: 'x' }).success);
  assert.equal(engineeringScope.safeParse({ ...scope, files: ['value.mjs'] }).success, false);
  assert.equal(engineeringScope.safeParse({ ...scope, check: '../outside.test.mjs' }).success, false);
  assert.equal(engineeringScope.safeParse({ projectId: 'demo', goal: 'x', continuation: { maxAttempts: 2, expiresAt: 1 } }).success, false);
  assert.equal(engineeringScope.safeParse({ ...scope, continuation: { maxAttempts: 100, expiresAt: 1 } }).success, false);
});

test('one approval lets the agent work in the project and the unchanged check accepts it', async t => {
  const { repo, state, g, delivery, patrol } = await fixture(t);
  state.agent = async workspace => { await writeFile(join(workspace, 'value.mjs'), 'export default 1;'); return '改好了 value.mjs，提交在 fix-value 分支。'; };
  assert.ok(await delivery.setup(scope));
  assert.equal(await delivery.next(), false, 'nothing runs before the Owner answers');
  const id = await approve(g, patrol, scope, delivery);
  assert.ok(await delivery.next());
  assert.equal(state.calls, 1);
  const row = job(state.storage, id);
  assert.equal(row.state, 'done', JSON.stringify(g.departmentReports('owner', 0)));
  assert.equal(JSON.parse(row.evidence).passed, true);
  assert.equal(await readFile(join(repo, 'value.mjs'), 'utf8'), 'export default 1;');
  assert.match(g.departmentReports('owner', 0).at(-1).summary, /跑过了[\s\S]*fix-value/);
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
  assert.deepEqual(delivery.spec('demo'), scope);
  assert.equal(job(state.storage, approved).state, 'queued');
  assert.equal(job(state.storage, offered).state, 'offered');

  const reopened = await state.reopen();
  assert.deepEqual(reopened.delivery.spec('demo'), scope, 'proposal and approved scope remain separate across restart');
  await reopened.delivery.next();
  assert.equal(job(state.storage, approved).state, 'done');
  assert.equal(job(state.storage, offered).state, 'offered');
  assert.equal(state.calls, 1);
  assert.equal(await reopened.delivery.next(), false, 'the proposed goal is never dispatched without a choice');

  assert.equal(reopened.g.command('owner', { version: 1, projectId: 'demo', expectedVersion: reopened.g.status('owner')[0].version,
    commandId: 'approve-replacement', type: 'RecordProjectDirective',
    payload: { kind: 'choose', sourceReportId: offered, payload: { optionId: 'continue' } } }).verdict, 'allow');
  assert.ok(reopened.patrol.applyAnswers());
  assert.deepEqual(reopened.delivery.spec('demo'), nextScope);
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
  assert.deepEqual(delivery.spec('demo'), scope);
  assert.equal(state.calls, 0);
});

test('a changed acceptance test or a failing one blocks the delivery', async t => {
  const { repo, state, g, delivery, patrol } = await fixture(t);
  state.agent = async workspace => { await writeFile(join(workspace, 'value.test.mjs'), "import test from 'node:test'; test('ok',()=>{});"); };
  const edited = await approve(g, patrol, scope, delivery);
  assert.ok(await delivery.next());
  assert.equal(job(state.storage, edited).state, 'blocked');
  assert.match(g.departmentReports('owner', 0).at(-1).summary, /被改动或删除/);

  await writeFile(join(repo, 'value.test.mjs'), checkSource);
  state.agent = async () => '试过了，没改好。';
  const failing = await approve(g, patrol, { ...scope, goal: 'value must really be 1' }, delivery);
  assert.ok(await delivery.next());
  assert.equal(job(state.storage, failing).state, 'blocked');
  assert.equal(JSON.parse(job(state.storage, failing).evidence).passed, false);
  assert.match(g.departmentReports('owner', 0).at(-1).summary, /没跑过/);
  assert.equal(state.calls, 2);
});

test('after a restart an interrupted delivery is only checked, never sent to the agent again', async t => {
  const { state, g, delivery, patrol } = await fixture(t);
  state.agent = async workspace => { await writeFile(join(workspace, 'value.mjs'), 'export default 1;'); };
  const id = await approve(g, patrol, scope, delivery);
  assert.ok(await delivery.next());
  // Simulate a crash during the agent call: the row was left running.
  state.storage.db.prepare("UPDATE engineering_delivery SET state='running' WHERE report_id=?").run(id);
  const reopened = await state.reopen();
  assert.equal(job(state.storage, id).state, 'interrupted');
  assert.ok(await reopened.delivery.next());
  assert.equal(job(state.storage, id).state, 'done');
  assert.equal(state.calls, 1);
});

test('without a check the agent just does the work and its whole account is the report', async t => {
  const { state, g, delivery, patrol } = await fixture(t);
  const account = '我完成了。' + '改了登录页和接口，'.repeat(120) + '最后一句没被截掉。';
  state.agent = async () => account;
  const id = await approve(g, patrol, { projectId: 'demo', goal: 'prepare a design' }, delivery);
  await delivery.next();
  assert.equal(job(state.storage, id).state, 'unverified');
  assert.ok(job(state.storage, id).detail.endsWith('最后一句没被截掉。'), 'the full account is kept for the secretary');
  const report = g.departmentReports('owner', 0).at(-1);
  assert.equal(report.kind, 'result', 'finishing without a check is a result, not a blocker');
  assert.match(report.summary, /做完了，下面是 agent 的说明/);
  assert.ok(report.summary.length <= 1000);
  assert.equal(delivery.overview()[0].lastAttempt.state, 'unverified');
  assert.equal(await delivery.next(), false);
});

test('an unrecognized agent return without a check stays unknown and is never replayed', async t => {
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

test('an already passing check stops before any call and does not claim a new delivery', async t => {
  const { repo, state, g, delivery, patrol } = await fixture(t);
  await writeFile(join(repo, 'value.mjs'), 'export default 1;');
  const id = await approve(g, patrol, finite(state), delivery);
  await delivery.next();
  assert.equal(state.calls, 0);
  assert.equal(job(state.storage, id).state, 'done');
  assert.equal(JSON.parse(job(state.storage, id).evidence).phase, 'before_execution');
  assert.match(g.departmentReports('owner', 0).at(-1).summary, /不将既有结果计作本轮新交付/);
});

test('one finite approval repairs a failed check using its evidence and stops as soon as it passes', async t => {
  const { repo, state, g, delivery, patrol } = await fixture(t);
  state.agent = async (workspace, { turn }) => {
    if (state.calls === 1) return { text: '第一次尝试仍有问题', sessionId: 'owned-session' };
    assert.equal(turn.context.previousAttempt.attempt, 1);
    assert.equal(turn.context.previousAttempt.evidence.passed, false);
    assert.match(turn.context.previousAttempt.evidence.output, /fail 1/);
    await writeFile(join(workspace, 'value.mjs'), 'export default 1;');
    return { text: '根据上一轮验收修复了 value', sessionId: 'owned-session' };
  };
  const id = await approve(g, patrol, finite(state), delivery);
  const approval = g.departmentReports('owner', 0).find(report => report.reportId === id);
  assert.match(approval.decision.options[0].cost, /最多 3 次/);
  assert.match(approval.decision.options[0].consequence, /到期.*通过立即停止/);
  await delivery.next();
  assert.equal(job(state.storage, id).state, 'queued');
  state.workspaces = [discovered(repo, [{ tool: 'codex', sessionId: 'owned-session', title: null, lastActiveAt: state.at, path: repo }])];
  await delivery.next();
  assert.equal(job(state.storage, id).state, 'done');
  assert.equal(state.calls, 2);
  assert.equal(state.turns[1].turn.sessionId, 'owned-session');
  assert.equal(await delivery.next(), false);
  const attempts = state.storage.db.prepare('SELECT attempt,state,context,evidence FROM engineering_delivery_attempts ORDER BY attempt').all();
  assert.deepEqual(attempts.map(row => row.state), ['failed_check', 'verified']);
  assert.equal(JSON.parse(attempts[1].context).previousAttempt.evidence.checkDigest, JSON.parse(attempts[0].evidence).checkDigest);
  assert.equal(delivery.overview()[0].attempts, 2);
});

test('finite repair stops at its approved call count, and a queued round survives a restart', async t => {
  const { state, g, delivery, patrol } = await fixture(t);
  state.agent = async () => '还没修好';
  const id = await approve(g, patrol, finite(state, 2), delivery);
  await delivery.next();
  assert.equal(job(state.storage, id).state, 'queued');
  const reopened = await state.reopen();
  await reopened.delivery.next();
  assert.equal(state.calls, 2);
  assert.equal(job(state.storage, id).state, 'blocked');
  assert.match(reopened.g.departmentReports('owner', 0).at(-1).summary, /已用完本次授权的 2 次调用/);
  assert.equal(await reopened.delivery.next(), false);
});

test('interruption only verifies current files and never starts the next repair automatically', async t => {
  const { state, g, delivery, patrol } = await fixture(t);
  const controller = new AbortController();
  state.agent = async () => { controller.abort(); throw new Error('process interrupted'); };
  const id = await approve(g, patrol, finite(state), delivery);
  await delivery.next(controller.signal);
  assert.equal(job(state.storage, id).state, 'running');
  const reopened = await state.reopen();
  assert.equal(job(state.storage, id).state, 'interrupted');
  await reopened.delivery.next();
  assert.equal(job(state.storage, id).state, 'blocked');
  assert.equal(state.calls, 1);
  assert.match(reopened.g.departmentReports('owner', 0).at(-1).summary, /不自动重新派发/);
  assert.equal(await reopened.delivery.next(), false);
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
  assert.equal(job(state.storage, id).state, 'done');
  assert.equal(job(state.storage, id).attempt_count, 1);
});

test('provider admission is retryable only before invocation; unknown execution is not replayed', async t => {
  const { state, g, delivery, patrol } = await fixture(t);
  state.quota = async () => { throw new DepartmentUnavailable('quota_unknown', state.at + 60_000); };
  const id = await approve(g, patrol, finite(state), delivery);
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

test('an unrelated project edit lets the running call finish, but blocks the next attempt', async t => {
  const { state, g, delivery, patrol } = await fixture(t);
  state.agent = async workspace => {
    assert.equal(g.command('owner', { version: 1, projectId: 'demo', expectedVersion: g.status('owner')[0].version,
      commandId: 'changed-while-running', type: 'RecordProjectDirective', payload: { kind: 'continue', payload: { constraint: 'new note' } } }).verdict, 'allow');
    await new Promise(resolve => setTimeout(resolve, 300));
    if (state.calls === 1) return 'not yet';
    await writeFile(join(workspace, 'value.mjs'), 'export default 1;');
    return 'fixed';
  };
  const id = await approve(g, patrol, finite(state), delivery);
  await delivery.next();
  assert.equal(state.calls, 1);
  const attempt = delivery.overview()[0].lastAttempt;
  assert.equal(attempt.state, 'failed_check');
  assert.equal(job(state.storage, id).state, 'queued');
  await delivery.next();
  assert.equal(state.calls, 1);
  assert.equal(job(state.storage, id).state, 'blocked');
  assert.match(g.departmentReports('owner', 0).at(-1).summary, /项目版本/);
});

test('pausing the project cancels the running call', async t => {
  const { state, g, delivery, patrol } = await fixture(t);
  state.agent = async (_workspace, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    state.storage.db.prepare("UPDATE projects SET state='paused' WHERE id='demo'").run();
  });
  const id = await approve(g, patrol, finite(state), delivery);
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
  assert.equal(delivery.overview()[0].state, 'done');
});

test('a repair attempt that passes on the next pre-check is credited to the earlier call', async t => {
  const { state, g, delivery, patrol } = await fixture(t);
  state.agent = async workspace => {
    await writeFile(join(workspace, 'value.mjs'), 'export default 1;');
    return 'fixed';
  };
  // The first acceptance run fails once (for example a flaky check); the work is already there before attempt two.
  let checks = 0;
  const { runCheck } = await import('../dist/core/engineering-delivery.js');
  const id = await approve(g, patrol, finite(state), delivery);
  delivery.check = async (workspace, check, signal) => ++checks === 2 ? { passed: false, output: 'flaky' } : runCheck(workspace, check, signal);
  await delivery.next();
  assert.equal(job(state.storage, id).state, 'queued');
  await delivery.next();
  assert.equal(state.calls, 1);
  assert.equal(job(state.storage, id).state, 'done');
  assert.match(g.departmentReports('owner', 0).at(-1).summary, /第 1 次调用结束时.*复核已通过/);
});

test('an interrupted call is still checked after its finite authorization expires', async t => {
  const { state, g, delivery, patrol } = await fixture(t);
  const id = await approve(g, patrol, finite(state), delivery);
  const controller = new AbortController();
  state.agent = async workspace => {
    await writeFile(join(workspace, 'value.mjs'), 'export default 1;');
    controller.abort();
    throw new Error('process interrupted');
  };
  await delivery.next(controller.signal);
  assert.equal(job(state.storage, id).state, 'running');
  state.at += 2 * 86_400_000;
  const reopened = await state.reopen();
  assert.equal(job(state.storage, id).state, 'interrupted');
  await reopened.delivery.next();
  assert.equal(job(state.storage, id).state, 'done');
  assert.equal(JSON.parse(job(state.storage, id).evidence).phase, 'recovery');
});

test('scope, project version, expiry and a changed frozen check stop later attempts', async t => {
  const { repo, state, g, delivery, patrol } = await fixture(t);
  state.agent = async () => 'still failing';
  let id = await approve(g, patrol, finite(state), delivery);
  await delivery.next();
  await writeFile(join(repo, 'value.test.mjs'), checkSource + '\n// changed');
  await delivery.next();
  assert.equal(job(state.storage, id).state, 'blocked');
  assert.equal(state.calls, 1);

  await writeFile(join(repo, 'value.test.mjs'), checkSource);
  id = await approve(g, patrol, { ...finite(state), goal: 'retry with an explicit expiry' }, delivery);
  await delivery.next();
  state.at += 86_400_000;
  await delivery.next();
  assert.equal(job(state.storage, id).state, 'blocked');
  assert.equal(state.calls, 2);
  assert.match(g.departmentReports('owner', 0).at(-1).summary, /已到期/);

  id = await approve(g, patrol, { ...finite(state), goal: 'respect project directives' }, delivery);
  state.agent = async () => {
    const result = g.command('owner', { version: 1, projectId: 'demo', expectedVersion: g.status('owner')[0].version,
      commandId: 'new-instruction', type: 'RecordProjectDirective', payload: { kind: 'continue', payload: { constraint: 'changed' } } });
    assert.equal(result.verdict, 'allow');
    return 'I returned after the project version changed';
  };
  await delivery.next();
  assert.equal(job(state.storage, id).state, 'queued');
  await delivery.next();
  assert.equal(job(state.storage, id).state, 'blocked');
  assert.equal(state.calls, 3);
  assert.match(g.departmentReports('owner', 0).at(-1).summary, /项目版本/);

  id = await approve(g, patrol, { ...finite(state), goal: 'original finite scope' }, delivery);
  await approve(g, patrol, { ...scope, goal: 'a newly approved replacement scope' }, delivery);
  await delivery.next();
  assert.equal(job(state.storage, id).state, 'blocked');
  assert.equal(state.calls, 3);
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

test('a named employee claims once, uses their runtime and submits to the Owner for review', async t => {
  const { state, delivery, g, patrol } = await fixture(t);
  const profile = { name: '小林', department: 'engineering', runtime: 'claude', instructions: '先复现再修改' };
  const employeeId = delivery.team.save(profile);
  const writerId = delivery.team.save({ ...profile, name: '阿禾', department: 'operations' });
  assert.equal(await delivery.setup({ ...scope, employeeId: writerId }), false);
  assert.equal(await delivery.setup({ ...scope, employeeId: 'missing' }), false);
  const reportId = await approve(g, patrol, { ...scope, employeeId }, delivery);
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
  assert.equal(reopened.delivery.team.overview().jobs[0].state, 'review');
  assert.ok(reopened.delivery.review({ reportId, accepted: true, note: '复核通过' }));
  assert.equal(reopened.delivery.review({ reportId, accepted: false, note: '过期操作' }), false);
  assert.match(reopened.delivery.team.overview().jobs[0].detail, /已修复导出[\s\S]*复核通过/);
});

test('returned delivery carries evidence across runtimes and fences prior reviews and startup receipts', async t => {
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
  const firstStarted = state.lastRun.started;
  assert.ok(delivery.review({ reportId, attempt: 1, accepted: false, note: '补充导出说明' }));
  const resume = { reportId, attempt: 1, runtime: 'codex' };
  assert.ok(delivery.resume(resume));
  assert.equal(delivery.resume(resume), false);
  firstStarted();
  const queued = delivery.team.overview().jobs[0];
  assert.equal(queued.runtime, null);
  assert.equal(queued.history[0].runtime, 'claude');
  const reopened = await state.reopen();
  state.agent = async () => {
    assert.match(state.lastRun.prompt, /补充导出说明/);
    assert.match(state.lastRun.prompt, /成果位于 value.mjs/);
    assert.match(state.lastRun.prompt, /branch.head/);
    assert.equal(await readFile(join(repo,'value.mjs'),'utf8'), 'export default 1;');
    return '已补充说明';
  };
  await reopened.delivery.next();
  assert.equal(state.calls, 2);
  assert.equal(state.lastRun.kind, 'codex');
  assert.match(state.lastRun.prompt,/核对产物/);
  assert.deepEqual(state.storage.db.prepare('SELECT agent,employee_snapshot FROM engineering_delivery_attempts ORDER BY attempt')
    .all().map(row => [row.agent,JSON.parse(row.employee_snapshot).instructions]), [['claude','核对产物'],['codex','核对产物']]);
  const current = reopened.delivery.team.overview().jobs[0];
  assert.equal(current.employeeId, employeeId);
  assert.equal(current.attempt, 2);
  assert.equal(current.state, 'review');
  assert.equal(reopened.delivery.review({ reportId, accepted: true, note: '' }), false);
  assert.ok(reopened.delivery.review({ reportId, attempt: 2, accepted: true, note: '' }));
});

test('continuation preserves the original acceptance test and rejects an unconfirmed exit', async t => {
  const { repo, state, delivery, g, patrol } = await fixture(t);
  const employeeId = delivery.team.save({ name: '研发', department: 'engineering', runtime: 'codex', instructions: '' });
  state.agent = async () => { await writeFile(join(repo,'value.mjs'),'export default 1;'); return '已处理'; };
  const reportId = await approve(g, patrol, { ...scope, employeeId }, delivery);
  await delivery.next();
  assert.ok(delivery.review({ reportId, accepted: false, note: '补充说明' }));
  const resume = { reportId, attempt: 1, runtime: 'claude' };
  state.storage.db.prepare('UPDATE engineering_delivery SET exit_confirmed=0 WHERE report_id=?').run(reportId);
  assert.equal(delivery.resume(resume), false);
  state.storage.db.prepare('UPDATE engineering_delivery SET exit_confirmed=1 WHERE report_id=?').run(reportId);
  await writeFile(join(repo, 'value.test.mjs'), checkSource + '\n');
  assert.ok(delivery.resume(resume));
  await delivery.next();
  assert.equal(state.calls, 1);
  assert.equal(job(state.storage,reportId).state, 'blocked');
  assert.match(job(state.storage,reportId).detail, /验收文件.*被改动/);
});

test('two accepted employees edit the same path in separate worktrees; recovery verifies the original worker tree', async t => {
  const { repo, state, delivery, g, patrol } = await fixture(t);
  execFileSync('git',['-C',repo,'add','.']);
  execFileSync('git',['-C',repo,'-c','user.name=fixture','-c','user.email=fixture@example.org','commit','-qm','base']);
  const assign = async name => {
    const employeeId = delivery.team.save({ name, department:'engineering', runtime:'codex', instructions:'' });
    return approve(g,patrol,{ ...scope,employeeId,goal:'修复 ' + name },delivery);
  };
  const first = await assign('A');
  const second = await assign('B');
  const workspaces = new Set();
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  const timeout = setTimeout(release,4000);
  state.agent = async workspace => {
    workspaces.add(workspace);
    if (workspaces.size === 2) release();
    await barrier;
    assert.equal(workspaces.size,2);
    await writeFile(join(workspace,'value.mjs'),'export default 1;');
    return '已修复';
  };
  try { await Promise.all([delivery.next(),delivery.next()]); } finally { clearTimeout(timeout); }
  for (const id of [first,second]) {
    const row = job(state.storage,id);
    assert.equal(row.state,'review',row.detail);
    assert.ok(workspaces.has(row.worktree));
  }
  assert.equal(await readFile(join(repo,'value.mjs'),'utf8'),'export default 0;');
  state.storage.db.prepare("UPDATE engineering_delivery SET state='running',exit_confirmed=0,worker_pid=? WHERE report_id=?").run(process.pid,first);
  const reopened = await state.reopen();
  await reopened.delivery.next();
  assert.equal(job(state.storage,first).state,'awaiting_worker');
  state.storage.db.prepare('UPDATE engineering_delivery SET worker_pid=2147483647,retry_at=0 WHERE report_id=?').run(first);
  await reopened.delivery.next();
  assert.equal(job(state.storage,first).state,'review');
  state.storage.db.prepare("UPDATE engineering_delivery SET state='running',exit_confirmed=0,worker_pid=NULL WHERE report_id=?").run(second);
  const unknown = await state.reopen();
  await unknown.delivery.next();
  assert.equal(job(state.storage,second).state,'unknown_start');
  assert.equal(await unknown.delivery.next(),false);
  assert.ok(unknown.delivery.confirmStopped({ reportId:second,attempt:1 }));
  await unknown.delivery.next();
  assert.equal(job(state.storage,second).state,'review');
  assert.equal(state.calls,2);
});

test('the engineering patrol leaves projects with a human decision or worker recovery pending', async t => {
  const { state, g, patrol, delivery } = await fixture(t);
  const employeeId = delivery.team.save({ name:'小林',department:'engineering',instructions:'',runtime:null });
  const reportId = await approve(g, patrol, { ...scope, employeeId }, delivery);
  const setState = state.storage.db.prepare('UPDATE engineering_delivery SET state=? WHERE report_id=?');
  state.at += 4 * 86_400_000;
  for (const status of ['review','returned','unknown_start','awaiting_worker']) {
    setState.run(status,reportId);
    assert.equal((await patrol.patrol('2026-12-07')).stalled,0,status);
  }
  setState.run('done',reportId);
  assert.equal((await patrol.patrol('2026-12-07')).stalled,1);
});

test('secretary work follows the session it continues, and new work only shares a clean default branch', async t => {
  const { repo, state, delivery } = await fixture(t);
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim();
  git('add', '-A');
  git('commit', '-qm', 'init');
  const main = git('symbolic-ref', '--short', 'HEAD');
  const minutes = n => state.at - n * 60_000;
  state.workspaces = [discovered(repo, [
    { tool: 'claude', sessionId: 'older', title: '别的事', lastActiveAt: minutes(30), path: repo },
    { tool: 'codex', sessionId: 'login', title: '修登录', lastActiveAt: minutes(60), path: repo },
  ])];
  const summary = id => state.storage.db.prepare('SELECT body FROM department_reports WHERE report_id=?').get(id).body;
  assert.deepEqual(await delivery.dispatch({ projectId: 'missing', goal: 'x', session: { mode: 'new' } }), { status: 'denied', reason: 'project_not_active' });

  // Clean, on the default branch, nobody in it: new work happens in the project itself.
  const first = await delivery.dispatch({ projectId: 'demo', goal: '把登录修完', session: { mode: 'new', tool: 'codex' } });
  assert.equal((await delivery.dispatch({ projectId: 'demo', goal: '把登录修完', session: { mode: 'new' } })).status, 'duplicate');
  assert.match(summary(first.reportId), new RegExp('主目录干净，在 ' + main + ' 上，没人在用，在项目目录里新开 Codex 会话'));
  state.agent = async workspace => {
    assert.equal(workspace, repo);
    await writeFile(join(repo, 'value.mjs'), 'export default 1;');
    return '改好了。';
  };
  assert.equal(await delivery.next(), true);
  assert.equal(job(state.storage, first.reportId).worktree, null);

  // value.mjs is now uncommitted. Work the secretary ties to the session in the project directory continues there anyway.
  const related = await delivery.dispatch({ projectId: 'demo', goal: '登录再加个记住我', session: { mode: 'resume', tool: 'codex', sessionId: 'login' } });
  assert.match(summary(related.reportId), /接着会话 login 做，它就在主目录里，在项目目录里续接 Codex 会话 login/);
  state.agent = async workspace => { assert.equal(workspace, repo); return '加好了。'; };
  assert.equal(await delivery.next(), true);
  assert.deepEqual([state.turns[1].agent.kind, state.turns[1].turn.sessionId], ['codex', 'login']);

  // Unrelated new work does not land on top of those changes: its own worktree, cut from the default branch.
  const isolated = await delivery.dispatch({ projectId: 'demo', goal: 'Write a README', session: { mode: 'new', tool: 'codex' } });
  assert.match(isolated.branch, /^perpetua\/[a-f0-9]{8}-write-a-readme$/);
  assert.match(summary(isolated.reportId), new RegExp('主目录有 1 个文件没提交，是别的事，从 ' + main + ' 开独立工作区，分支 perpetua/.*新开 Codex 会话'));
  let used;
  state.agent = async workspace => { used = workspace; await writeFile(join(workspace, 'README.md'), '# demo'); return '写好了。'; };
  assert.equal(await delivery.next(), true);
  assert.notEqual(used, repo);
  assert.equal(execFileSync('git', ['-C', used, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim(), isolated.branch);
  assert.equal(await readFile(join(used, 'value.mjs'), 'utf8'), 'export default 0;', 'the worktree starts from the default branch');
  assert.equal(await readFile(join(repo, 'value.mjs'), 'utf8'), 'export default 1;', "the project's uncommitted change is untouched");
  await assert.rejects(readFile(join(repo, 'README.md')), 'the work stays on its branch');

  // A session that works in that worktree is continued there.
  state.workspaces[0].sessions.push({ tool: 'claude', sessionId: 'readme', title: 'README', lastActiveAt: minutes(20), path: used });
  const followUp = await delivery.dispatch({ projectId: 'demo', goal: 'README 加安装说明', session: { mode: 'resume', tool: 'claude', sessionId: 'readme' } });
  assert.match(summary(followUp.reportId), /它在独立工作区 .* 里，就在那里接着做，续接 Claude Code 会话 readme/);
  state.agent = async workspace => { assert.equal(workspace, used); return '加好了。'; };
  assert.equal(await delivery.next(), true);
  assert.deepEqual([state.turns[3].agent.kind, state.turns[3].turn.sessionId], ['claude', 'readme']);

  // A clean project directory on another branch is busy with something else too.
  git('add', '-A');
  git('commit', '-qm', 'value');
  git('checkout', '-qb', 'feature');
  const offBranch = await delivery.dispatch({ projectId: 'demo', goal: '改文案', session: { mode: 'new' } });
  assert.match(summary(offBranch.reportId), new RegExp('主目录在分支 feature 上做别的事，从 ' + main + ' 开独立工作区'));

  // Asked for explicitly, the project directory is used; a session that has gone starts anew.
  const forced = await delivery.dispatch({ projectId: 'demo', goal: '写测试', session: { mode: 'resume', tool: 'codex', sessionId: 'gone' }, workspace: 'main' });
  assert.match(summary(forced.reportId), /按要求用主目录/);
});

test('a session that was active minutes ago keeps secretary work out of the project directory', async t => {
  const { repo, state, delivery } = await fixture(t);
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init']);
  state.workspaces = [discovered(repo, [{ tool: 'claude', sessionId: 'live', title: '正在改', lastActiveAt: state.at - 3 * 60_000, path: repo }])];
  const queued = await delivery.dispatch({ projectId: 'demo', goal: '加个开关', session: { mode: 'new', tool: 'claude' } });
  assert.match(state.storage.db.prepare('SELECT body FROM department_reports WHERE report_id=?').get(queued.reportId).body,
    /3 分钟前主目录还有 Claude Code 会话在动，从 \S+ 开独立工作区/);
  // Two pieces of work in their own worktrees do not wait for each other.
  const second = await delivery.dispatch({ projectId: 'demo', goal: '改文案', session: { mode: 'new' }, workspace: 'worktree' });
  assert.ok(second.branch);
  const seen = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  state.agent = async workspace => { seen.push(workspace); if (seen.length === 1) await gate; return 'ok'; };
  const first = delivery.next();
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(await delivery.next(), true);
  release();
  await first;
  assert.equal(new Set(seen).size, 2);
  assert.ok(seen.every(workspace => workspace !== repo));
});

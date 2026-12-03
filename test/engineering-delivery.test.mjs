import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from '../dist/core/storage.js';
import { Governance } from '../dist/core/governance.js';
import { EngineeringDelivery, engineeringScope } from '../dist/core/engineering-delivery.js';
import { EngineeringPatrol } from '../dist/core/engineering.js';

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
  const state = { storage: await Storage.open(path), calls: 0, agent: async () => {} };
  t.after(() => state.storage.close());
  state.open = () => {
    const g = new Governance(state.storage);
    const delivery = new EngineeringDelivery(state.storage.db, g, 'owner', (kind = 'codex') => ({ kind, bin: 'fixture' }), undefined,
      async (agent, workspace, prompt, _signal, record, started) => {
        started?.();
        state.lastRun = { prompt, kind: agent.kind, started };
        state.calls++;
        assert.equal(workspace, repo);
        assert.match(prompt, /不要修改 value\.test\.mjs/);
        record('{"type":"turn.completed","usage":{"input_tokens":17,"output_tokens":8}}');
        return state.agent(workspace);
      });
    return { g, delivery, patrol: new EngineeringPatrol(state.storage.db, g, 'owner', { discover: async () => [], delivery }) };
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

test('the scope names a goal and an optional acceptance test, not a list of files', () => {
  assert.ok(engineeringScope.safeParse({ projectId: 'demo', goal: 'x' }).success);
  assert.equal(engineeringScope.safeParse({ ...scope, files: ['value.mjs'] }).success, false);
  assert.equal(engineeringScope.safeParse({ ...scope, check: '../outside.test.mjs' }).success, false);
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
  assert.match(g.departmentReports('owner', 0).at(-1).summary, /独立验收通过[\s\S]*fix-value/);
  assert.equal(JSON.parse(state.storage.db.prepare('SELECT usage FROM department_calls').get().usage)[0].input_tokens, 17);
  assert.equal(await delivery.next(), false);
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
  assert.match(g.departmentReports('owner', 0).at(-1).summary, /验收没通过/);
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
  await delivery.next();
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
  state.agent = () => writeFile(join(repo,'value.mjs'),'export default 1;');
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
  assert.match(job(state.storage,reportId).detail, /验收文件已变化/);
});

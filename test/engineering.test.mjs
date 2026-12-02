import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { EngineeringPatrol, readGitActivity } from '../dist/core/engineering.js';
import { Governance } from '../dist/core/governance.js';
import { Storage } from '../dist/core/storage.js';

const at = iso => Date.parse(iso);
const day = 86_400_000;

async function setup(t) {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const clock = { value: at('2026-12-02T23:00:00Z') }; // 07:00 in Shanghai
  const now = () => clock.value;
  const kernel = new Governance(storage, { now });
  let serial = 0;
  const command = (type, payload, projectId) => {
    const current = kernel.status('owner').find(project => project.id === projectId);
    return kernel.command('owner', { version: 1, commandId: 'eng-' + ++serial, type, projectId,
      ...(current ? { expectedVersion: current.version } : {}), payload });
  };
  const create = (id, state = 'active') => {
    assert.equal(command('CreateProject', { title: id.toUpperCase(), workspace: '/work/' + id }, id).verdict, 'allow');
    storage.db.prepare('UPDATE projects SET state=? WHERE id=?').run(state, id);
  };
  create('busy'); create('idle'); create('blank'); create('new'); create('quiet', 'draft'); create('quietidle', 'draft'); create('ops'); create('dropped');
  storage.db.prepare("UPDATE projects SET created_at=? WHERE id IN ('idle','blank')").run(clock.value - 6 * day);
  assert.equal(command('ConfigureOwnerAttention', { intervalMs: 60_000, timeZone: 'Asia/Shanghai', dailyLimit: 3,
    maxDecisionsPerDigest: 5 }, 'busy').verdict, 'allow');
  storage.db.prepare("INSERT INTO project_department(owner_id,project_id,department) VALUES ('owner','ops','operations')").run();
  storage.db.prepare("INSERT INTO project_department(owner_id,project_id,department,stopped_at) VALUES ('owner','dropped','engineering',1)").run();
  const sessions = {
    busy: [{ tool: 'codex', sessionId: 's1', title: null, lastActiveAt: clock.value - 2 * 3_600_000 }],
    idle: [{ tool: 'claude', sessionId: 's2', title: null, lastActiveAt: clock.value - 5 * day }],
    quiet: [{ tool: 'dsh', sessionId: 's3', title: null, lastActiveAt: clock.value - 3_600_000 }],
    quietidle: [], blank: [], ops: [], dropped: [],
  };
  const gitReads = [];
  const patrol = new EngineeringPatrol(storage.db, kernel, 'owner', { now,
    discover: async () => Object.entries(sessions).map(([id, list]) => ({ workspace: '/work/' + id, title: id, lastActiveAt: null,
      sources: [], sessions: list, git: null })),
    git: async workspace => {
      gitReads.push(workspace);
      return workspace === '/work/busy' ? { lastCommitAt: clock.value - 3 * 3_600_000, commitsLastDay: 4, uncommitted: 2, branch: 'main' }
        : workspace === '/work/idle' ? { lastCommitAt: clock.value - 6 * day, commitsLastDay: 0, uncommitted: 1, branch: 'feat' } : undefined;
    } });
  const choose = (reportId, optionId, projectId) => command('RecordProjectDirective', { kind: 'choose', sourceReportId: reportId,
    payload: { optionId } }, projectId);
  return { storage, kernel, patrol, clock, gitReads, choose, command };
}

test('the daily patrol reports progress and asks about stalled active projects only', async t => {
  const { kernel, patrol, clock, gitReads, storage } = await setup(t);
  assert.equal(await patrol.runDue(), false, 'not before 07:45 local time');
  clock.value += 50 * 60_000;
  assert.equal(await patrol.runDue(), true);
  assert.equal(await patrol.runDue(), false, 'once a day');
  assert.deepEqual(gitReads.sort(), ['/work/blank', '/work/busy', '/work/idle', '/work/new', '/work/quiet', '/work/quietidle'],
    'operations and stopped projects are not 研发部 work');
  const reports = kernel.departmentReports('owner', 0);
  const by = id => reports.filter(report => report.projectId === id);
  assert.deepEqual(by('busy').map(report => [report.department, report.kind, report.urgency]), [['engineering', 'result', 'digest']]);
  assert.match(by('busy')[0].summary, /「BUSY」过去一天有进展：4 次提交，最近在 Codex 会话里，3 小时前，2 个文件还没提交，分支 main。/);
  assert.match(by('quiet')[0].summary, /最近在 DSH 会话里/);
  assert.deepEqual(by('idle').map(report => report.kind), ['stalled']);
  assert.match(by('idle')[0].summary, /已经 5 天没有会话也没有提交，还有 1 个文件没提交/);
  assert.deepEqual(by('idle')[0].decision.options.map(option => option.id), ['continue', 'pause', 'stop']);
  assert.match(by('blank')[0].summary, /还没有任何会话或提交记录/);
  assert.deepEqual(by('new'), [], 'a new project without activity gets three days before its first stall');
  assert.deepEqual(by('quietidle'), [], 'quiet projects are never nagged about stalls');

  clock.value += day;
  await patrol.runDue();
  // A delivery scope confirmed for 'new' must not hold back its first stall reminder.
  storage.db.prepare("INSERT INTO engineering_stalls VALUES ('owner','scope-x','new',?,NULL,NULL)").run(clock.value);
  const again = kernel.departmentReports('owner', 0).filter(report => report.kind === 'stalled');
  assert.equal(again.length, 2, 'a stall is not raised again within three days');
  clock.value += 2 * day;
  await patrol.runDue();
  const stalls = kernel.departmentReports('owner', 0).filter(report => report.kind === 'stalled');
  assert.equal(stalls.length, 5);
  assert.equal(stalls.filter(report => report.projectId === 'new').length, 1);
});

test('a later project directive takes precedence over an unapplied patrol answer', async t => {
  const { kernel, patrol, clock, command, choose } = await setup(t);
  clock.value += 50 * 60_000;
  await patrol.runDue();
  const report = kernel.departmentReports('owner', 0).find(item => item.projectId === 'idle');
  assert.equal(choose(report.reportId, 'stop', 'idle').verdict, 'allow');
  assert.equal(command('RecordProjectDirective', { kind: 'continue', payload: {} }, 'idle').verdict, 'allow');
  assert.equal(patrol.applyAnswers(), true);
  assert.equal(kernel.status('owner').find(project => project.id === 'idle').state, 'active');
  assert.equal(patrol.overview().stalls.find(item => item.projectId === 'idle').outcome, 'stop:version_conflict');
});

test('answers to a stall pause or stop the project, and continuing waits for the next window', async t => {
  const { kernel, patrol, clock, choose, storage } = await setup(t);
  clock.value += 50 * 60_000;
  await patrol.runDue();
  const stall = id => kernel.departmentReports('owner', 0).find(report => report.projectId === id && report.kind === 'stalled');
  assert.equal(patrol.applyAnswers(), false);
  assert.equal(choose(stall('idle').reportId, 'pause', 'idle').verdict, 'allow');
  assert.equal(choose(stall('blank').reportId, 'stop', 'blank').verdict, 'allow');
  assert.equal(patrol.applyAnswers(), true);
  assert.equal(patrol.applyAnswers(), true);
  assert.equal(patrol.applyAnswers(), false);
  const project = id => storage.db.prepare(`SELECT p.state,d.stopped_at,d.pause_until FROM projects p
    LEFT JOIN project_department d ON d.owner_id=p.owner_id AND d.project_id=p.id WHERE p.id=?`).get(id);
  assert.equal(project('idle').state, 'paused');
  assert.equal(project('idle').pause_until, clock.value + 7 * day);
  assert.ok(project('blank').stopped_at);
  assert.deepEqual(patrol.overview().stalls.map(item => [item.projectId, item.outcome]).sort(), [['blank', 'stop'], ['idle', 'pause']]);

  clock.value += 4 * day;
  await patrol.runDue();
  const reports = kernel.departmentReports('owner', 0);
  assert.equal(reports.filter(report => report.projectId === 'blank').length, 1, 'a stopped project is never patrolled again');
  assert.equal(reports.filter(report => report.projectId === 'idle').length, 1, 'a paused project is skipped');
});

test('git activity is read from the repository itself', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'perpetua-patrol-git-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const run = args => execFileSync('git', ['-C', repo, ...args], { env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  run(['init', '-q', '-b', 'main']);
  await writeFile(join(repo, 'a.txt'), 'a');
  run(['add', '.']);
  run(['commit', '-q', '-m', 'a']);
  await writeFile(join(repo, 'b.txt'), 'b');
  const activity = await readGitActivity(repo, Date.now() - day);
  assert.deepEqual([activity.commitsLastDay, activity.uncommitted, activity.branch], [1, 1, 'main']);
  assert.ok(Date.now() - activity.lastCommitAt < 60_000);
  assert.equal(await readGitActivity(join(repo, 'missing'), 0), undefined);
});

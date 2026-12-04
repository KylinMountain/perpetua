import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { EngineeringDelivery } from '../dist/core/engineering-delivery.js';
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
  return { storage, kernel, patrol, clock, gitReads, choose, command, sessions };
}

test('the daily patrol reports activity separately and asks about delivery stalls in active projects', async t => {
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
  assert.match(by('busy')[0].summary, /「BUSY」活动记录：4 次提交，最近在 Codex 会话里，3 小时前，2 个文件还没提交，分支 main。验收交付：尚无可核验的 accepted 交付/);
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
  assert.equal(stalls.length, 6, 'recent activity does not excuse the busy project from a delivery stall');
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


test('frequent commits and sessions cannot reset an accepted-delivery stall or repeat its pending decision',async t=>{
  const {storage,kernel,patrol,clock,sessions}=await setup(t);
  storage.db.prepare("UPDATE projects SET created_at=? WHERE id='busy'").run(clock.value-6*day);
  const first=await patrol.patrol('2026-12-03');
  assert.equal(first.progressed,0,'execution activity is not accepted progress');
  const decisions=()=>kernel.departmentReports('owner',0).filter(row=>row.projectId==='busy' && row.kind==='stalled');
  assert.equal(decisions().length,1); assert.match(decisions()[0].summary,/近期仍有会话或提交，但尚无新的验收交付/);
  clock.value+=3_600_000; sessions.busy[0].lastActiveAt=clock.value;
  await patrol.patrol('2026-12-03');
  assert.equal(decisions().length,1,'new session activity cannot create another authorization request for the same gap');
});

async function goalFixture(t) {
  const base=await setup(t);
  const {storage,kernel,clock,command}=base;
  storage.db.prepare("UPDATE projects SET state='paused' WHERE id!='busy'").run();
  assert.equal(command('ActivateCharter',{purpose:'按已验收目标推进',reportIntervalMs:3_600_000},'busy').verdict,'allow');
  const delivery=new EngineeringDelivery(storage.db,kernel,'owner',()=>({kind:'codex',bin:'fixture'}),undefined,
    async()=>{throw new Error('patrol must not invoke an unapproved engineer');},undefined,()=>clock.value);
  const patrol=new EngineeringPatrol(storage.db,kernel,'owner',{now:()=>clock.value,delivery,discover:async()=>[],git:async()=>undefined});
  const setGoal=(goalId,target,reviewIntervalMs=2*3_600_000)=>{
    assert.equal(command('SetGoal',{goalId,title:goalId,baseline:'已有原型',target,criteria:{kind:'fixtureValue',expected:target},reviewIntervalMs},'busy').verdict,'allow');
    return Number(storage.db.prepare("SELECT version FROM goals WHERE owner_id='owner' AND project_id='busy' AND id=?").get(goalId).version);
  };
  const commit=(goalId,goalVersion,id,deliverable)=>storage.db.prepare(`INSERT INTO commitments
    (owner_id,project_id,id,goal_id,goal_version,deliverable,due_at,created_at) VALUES ('owner','busy',?,?,?,?,?,?)`)
    .run(id,goalId,goalVersion,deliverable,clock.value+day,clock.value);
  const accept=(reportId,goal,parentRequestId=null)=>{
    kernel.reportFromDepartment('owner',{reportId,projectId:'busy',department:'engineering',kind:'accepted',factKey:reportId,
      causationId:reportId,evidenceRefs:[reportId],createdAt:clock.value,urgency:'digest',summary:'原工单已接单'});
    storage.db.prepare(`INSERT INTO engineering_delivery(owner_id,report_id,project_id,project_version,goal,state,attempt_count,check_digest,evidence,finished_at,parent_request_id)
      VALUES ('owner',?,'busy',1,?,'done',1,?,?,?,?)`).run(reportId,JSON.stringify({projectId:'busy',goal}), 'a'.repeat(64),JSON.stringify({passed:true}),clock.value,parentRequestId);
    kernel.reportFromDepartment('owner',{reportId:'delivery-'+reportId,projectId:'busy',department:'engineering',kind:'result',factKey:'delivery-'+reportId,
      causationId:reportId,evidenceRefs:[reportId],createdAt:clock.value,urgency:'digest',summary:'独立验收通过'});
  };
  return {...base,delivery,patrol,setGoal,commit,accept};
}

test('after a done work order the first short goal window proposes its remaining commitment without waiting three days',async t=>{
  const {storage,kernel,patrol,clock,setGoal,commit,accept,delivery}=await goalFixture(t);
  const version=setGoal('export','完整导出'); commit('export',version,'export-next','补齐导出的回归用例');
  accept('first-delivery','完成导出原型','export');
  clock.value+=3_600_000;
  await patrol.patrol('2026-12-03');
  assert.equal(kernel.departmentReports('owner',0).filter(row=>row.kind==='decision').length,0);
  clock.value+=3_600_000+1;
  await patrol.patrol('2026-12-03');
  const proposed=kernel.departmentReports('owner',0).find(row=>row.kind==='decision');
  assert.ok(proposed); assert.match(proposed.summary,/已到目标复核窗口/); assert.match(proposed.summary,/补齐导出的回归用例/);
  assert.ok(proposed.evidenceRefs.includes('export-next')); assert.ok(proposed.evidenceRefs.includes('first-delivery'));
  const row=storage.db.prepare('SELECT * FROM engineering_delivery WHERE report_id=?').get(proposed.reportId);
  assert.equal(row.state,'offered'); assert.equal(JSON.parse(row.goal).parentRequestId,'export-next');
  assert.equal(JSON.parse(row.goal).requireOwnerReview,true); assert.equal(JSON.parse(row.goal).continuation,undefined);
  assert.equal(await delivery.next(),false,'the new bounded proposal still needs the Owner decision');
});

test('unanswered proposal suspends only its own goal and a waiting report cannot supersede that decision',async t=>{
  const {storage,kernel,patrol,clock,setGoal,commit}=await goalFixture(t);
  commit('first',setGoal('first','完成第一项'),'c-first','交付第一项');
  clock.value+=2*3_600_000+1; await patrol.patrol('2026-12-03');
  const first=kernel.departmentReports('owner',0).find(row=>row.kind==='decision'); assert.ok(first);
  commit('second',setGoal('second','完成第二项'),'c-second','交付第二项');
  clock.value+=2*3_600_000+1; await patrol.patrol('2026-12-03');
  const decisions=kernel.departmentReports('owner',0).filter(row=>row.kind==='decision');
  assert.equal(decisions.length,2); assert.ok(decisions.some(row=>row.evidenceRefs.includes('c-second')));
  assert.equal(storage.db.prepare('SELECT superseded_at FROM department_reports WHERE report_id=?').get(first.reportId).superseded_at,null);
  assert.equal(storage.db.prepare("SELECT count(*) AS n FROM engineering_delivery WHERE state='offered'").get().n,2);
  clock.value+=60_000; await patrol.patrol('2026-12-03');
  assert.equal(kernel.departmentReports('owner',0).filter(row=>row.kind==='decision').length,2);
});

test('accepted evidence replaces activity as progress and a completed objective produces a concrete wait rather than another identical call',async t=>{
  const {storage,kernel,patrol,clock,setGoal,accept}=await goalFixture(t);
  setGoal('done-goal','已完成目标',3_600_000); accept('complete-once','已完成目标','done-goal');
  const atAcceptance=await patrol.patrol('2026-12-03'); assert.equal(atAcceptance.progressed,1);
  clock.value+=3_600_000+1; await patrol.patrol('2026-12-03');
  const reports=kernel.departmentReports('owner',0);
  assert.ok(reports.some(row=>/本轮交付 complete-once 已验收/.test(row.summary)));
  assert.equal(reports.filter(row=>row.kind==='decision').length,0);
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM engineering_delivery').get().n,1);
});

test('inactive goal states cannot create new proposals while another active goal still progresses',async t=>{
  const {storage,kernel,patrol,clock,setGoal}=await goalFixture(t);
  for (const state of ['paused','abandoned','proposed','achieved']) {
    setGoal(state,'交付 '+state);
    storage.db.prepare("UPDATE goals SET state=? WHERE owner_id='owner' AND project_id='busy' AND id=?").run(state,state);
  }
  clock.value+=4*day;
  await patrol.patrol('2026-12-07');
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM engineering_delivery').get().n,0,
    'inactive goals must not fall back to a new project-wide authorization');
  setGoal('active','交付仍有效的目标');
  clock.value+=2*3_600_000+1;
  await patrol.patrol('2026-12-07');
  const decisions=kernel.departmentReports('owner',0).filter(row=>row.decision);
  assert.equal(decisions.length,1); assert.match(decisions[0].summary,/交付仍有效的目标/);
  assert.equal(storage.db.prepare("SELECT count(*) AS n FROM engineering_delivery WHERE state='offered'").get().n,1);
});

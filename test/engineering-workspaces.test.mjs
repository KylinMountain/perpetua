import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { Storage } from '../dist/core/storage.js';
import { Governance } from '../dist/core/governance.js';
import { processExited, runAgentSession } from '../dist/core/agent-session-runner.js';
import { EngineeringDelivery } from '../dist/business/engineering/engineering-delivery.js';
import { EngineeringPatrol } from '../dist/business/engineering/engineering.js';
import { engineeringArtifactDigest, engineeringArtifactDigestSync } from '../dist/core/workspace-artifact-digest.js';
import { beginExecution, executionAttempt, recordExecution, revokeExecution } from '../dist/core/execution-protocol.js';
import { dshReceiptBackoffMs } from '../dist/core/dsh-receipt-checks.js';
import { WorkspaceRegistry } from '../dist/core/workspace-registry.js';

const hash = text => createHash('sha256').update(text).digest('hex');
const capabilities = { persistent: true, historyReadable: true, resumable: true, openable: false };
const inside = (parent, child) => { const path = relative(parent, child); return path === '' || (!path.startsWith('..' + sep) && path !== '..' && !path.startsWith(sep)); };
const native = (turn, id) => turn.onNative?.({ backend: 'codex', cwd: turn.cwd, nativeSessionId: id, capabilities });
const scanned = (repo, id, at) => ({ workspace: repo, title: 'Engineering', lastActiveAt: at, sources: [], git: null,
  sessions: [{ tool: 'codex', sessionId: id, title: 'Owner conversation', lastActiveAt: at, path: repo }] });

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'perpetua-engineering-workspaces-')));
  const repo = join(root, 'repo'), database = join(root, 'state.sqlite');
  await mkdir(repo);
  execFileSync('git', ['-C', repo, 'init', '-q']);
  await writeFile(join(repo, 'value.mjs'), 'export default 0;');
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base']);
  const state = { storage: await Storage.open(database), at: Date.now(), turns: [], discovered: [], quota: async () => {},
    run: async () => 'No change' };
  t.after(() => { state.storage.close(); return rm(root, { recursive: true, force: true }); });
  const now = () => state.at;
  const open = () => {
    const g = new Governance(state.storage, { now });
    const registry = new WorkspaceRegistry(state.storage.db, 'owner', { dataDirectory: join(root, 'data'), now });
    const delivery = new EngineeringDelivery(state.storage.db, g, 'owner', (kind = 'codex') => ({ kind, bin: 'fixture-' + kind }),
      kind => state.quota(kind), async (agent, workspace, prompt, signal, record, turn) => {
        if (state.autoStart!==false) turn.started?.();
        state.turns.push({ agent, workspace, prompt, turn });
        record('{"type":"turn.completed","usage":{"input_tokens":9,"output_tokens":4}}');
        return state.run(workspace, { agent, prompt, signal, turn });
      }, now, { workspaces: registry, discover: async () => state.discovered,
        agentFor: kind => ({ kind, bin: 'fixture-' + kind }), observeDshTurn: async (...args) => state.observeDsh?.(...args),
        connectDshWorktree: async () => state.dshWorktreeDesktop });
    const patrol = new EngineeringPatrol(state.storage.db, g, 'owner', { discover: async () => [], delivery, now });
    return { g, registry, delivery, patrol };
  };
  const opened = open();
  const command = (type, payload) => {
    const current = opened.g.status('owner').find(item => item.id === 'eng');
    const result = opened.g.command('owner', { version: 1, projectId: 'eng', commandId: randomUUID(), type, payload,
      ...(current ? { expectedVersion: current.version } : {}) });
    assert.equal(result.verdict, 'allow', result.reason);
    return result;
  };
  command('CreateProject', { title: 'Engineering', workspace: repo });
  command('ActivateCharter', { purpose: 'Implement the bounded value change.', reportIntervalMs: 60_000 });
  command('SetBudget', { units: 30 });
  command('RecordProjectDirective', { kind: 'handover', payload: { department: 'engineering' } });
  const reopen = async () => {
    state.storage.close(); state.storage = await Storage.open(database);
    const recovered = open(); recovered.registry.recoverLaunching(); return recovered;
  };
  const input = { projectId: 'eng', goal: 'Make value equal 1', session: { mode: 'new', tool: 'codex' },
    workspace: 'main', operationId: 'engineering-request' };
  const row = id => state.storage.db.prepare('SELECT * FROM engineering_delivery WHERE owner_id=? AND report_id=?').get('owner', id);
  return { root, repo, state, ...opened, command, reopen, restartServices: open, input, row };
}

test('directory discovery exposes ambient history without claiming it as the employee work session', async t => {
  const { repo, state, registry, delivery, patrol, command, row } = await fixture(t);
  state.discovered = [scanned(repo, 'ambient-owner-session', state.at - 1000)];
  const ambient = registry.recordHistory({ backend: 'codex', nativeSessionId: 'ambient-owner-session', cwd: repo, sourceRef: 'fixture:directory-discovery' });
  state.run = async (workspace, { turn }) => {
    assert.equal(turn.sessionId, null, 'directory proximity is not permission to resume the Owner conversation');
    native(turn, 'named-engineer-session');
    await writeFile(join(workspace, 'value.mjs'), 'export default 1;');
    return { text: 'Implemented the bounded change.', sessionId: 'named-engineer-session' };
  };
  assert.ok(await delivery.setup({ projectId: 'eng', goal: 'Make value equal 1' }));
  const offered = delivery.overview('eng')[0].reportId;
  command('RecordProjectDirective', { kind: 'choose', sourceReportId: offered, payload: { optionId: 'continue' } });
  assert.ok(patrol.applyAnswers()); assert.ok(await delivery.next());
  assert.equal(row(offered).state, 'in_review'); assert.equal(state.turns.length, 1);
  const owned = registry.sessions({ taskRef: 'ticket:' + row(offered).ticket_key }).filter(item => item.backend === 'codex');
  assert.equal(owned.length, 1); assert.equal(owned[0].nativeSessionId, 'named-engineer-session');
  assert.equal(owned[0].employeeId, row(offered).employee_id);
  const history = registry.sessions().find(item => item.sessionRef === ambient.sessionRef);
  assert.equal(history.scopeKind, 'unassigned'); assert.equal(history.employeeId, null); assert.equal(history.taskRef, null);
  assert.equal(history.uses.length, 0); assert.equal(history.nativeSessionId, 'ambient-owner-session');
});

test('an unknown native engineering result retains its input and cannot be redispatched or replayed after restart', async t => {
  const { state, registry, delivery, input, row, reopen } = await fixture(t);
  state.run = async (_workspace, { turn }) => { native(turn, 'unknown-engineer-session'); return undefined; };
  const request = { ...input, goal: 'Prepare a bounded design without assuming completion' };
  const assigned = await delivery.dispatch(request); assert.equal(assigned.status, 'queued'); await delivery.next();
  const taskRef = 'ticket:' + row(assigned.reportId).ticket_key;
  const session = registry.sessions({ taskRef }).find(item => item.backend === 'codex');
  assert.equal(session.state, 'unknown'); assert.equal(session.nativeSessionId, 'unknown-engineer-session');
  assert.equal(session.uses[0].receipt.outcome, 'unknown');
  assert.ok(registry.artifacts({ taskRef }).some(item => item.relativePath.includes('/input-')));
  assert.equal(row(assigned.reportId).state, 'blocked'); assert.equal(state.turns.length, 1);
  assert.equal(await delivery.next(), false);
  const recovered = await reopen();
  assert.equal(await recovered.delivery.next(), false);
  const duplicate = await recovered.delivery.dispatch(request);
  assert.equal(duplicate.status, 'duplicate'); assert.equal(duplicate.reportId, assigned.reportId);
  assert.equal(await recovered.delivery.next(), false); assert.equal(state.turns.length, 1);
  assert.equal(recovered.registry.sessions({ taskRef }).find(item => item.backend === 'codex').state, 'unknown');
});

test('DSH, Claude Code and Codex choose their own checkout and retain the original identity across revisions', async t => {
  const {root,repo,state,delivery,input,reopen,row}=await fixture(t);
  for(const tool of ['dsh','claude','codex']) {
    const nativeId='native-'+tool,cwd=join(root,tool+'-selected-worktree');
    let calls=0;
    state.run=async (workspace,{agent,turn,prompt})=>{
      assert.equal(agent.kind,tool);
      if(calls++===0){
        assert.equal(workspace,repo);
        assert.equal(turn.sessionId,null);
        assert.match(prompt,/是否创建 worktree 由你/);
        execFileSync('git',['-C',repo,'worktree','add','-qb','chosen-'+tool,cwd]);
      }else{
        assert.equal(turn.sessionId,nativeId);
        assert.equal(workspace,cwd);
      }
      assert.equal(turn.cwd,repo,'native resume still keys on the startup directory');
      turn.onNative({backend:tool,cwd:turn.cwd,nativeSessionId:nativeId,capabilities});
      return {text:'Finished.\n执行目录：'+cwd,sessionId:nativeId};
    };
    const work=await delivery.dispatch({...input,workspace:'auto',operationId:tool,goal:'Work with '+tool,session:{mode:'new',tool}});
    const expected={backend:tool,ticketKey:work.ticketKey,nativeSessionId:nativeId,state:'available',cwd,startedAt:state.at};
    await delivery.next();
    assert.equal(row(work.reportId).worktree,cwd);
    assert.deepEqual(delivery.ticketDetail(work.ticketKey).sessions,[expected]);
    state.at+=1000;
    assert.equal(delivery.revise({reportId:work.ticketKey,note:'Continue in the same workspace.'}).status,'queued');
    await delivery.next();
    assert.equal(calls,2);
    assert.equal(row(work.reportId).worktree,cwd);
    assert.ok(delivery.close({reportId:work.reportId}));
    assert.equal(await delivery.cleanupWorktrees(),false,'Perpetua never removes the agent-owned workspace');
    assert.equal(await realpath(cwd),cwd);
  }
  const last=delivery.overview('eng')[0];
  const beforeRestart=delivery.ticketDetail(last.ticketKey).sessions;
  assert.deepEqual((await reopen()).delivery.ticketDetail(last.ticketKey).sessions,beforeRestart);
});

test('reopening an old Git ticket keeps its database-side worktree and native session', async t => {
  const { root, state, delivery, input, row, reopen } = await fixture(t);
  const work = await delivery.dispatch({ ...input, workspace: 'worktree' });
  state.storage.db.prepare("UPDATE engineering_delivery SET goal=json_remove(goal,'$.ticketWorkspace','$.agentCheckout') WHERE report_id=?").run(work.reportId);
  const cwd = join(root, 'state.sqlite.worktrees', work.reportId);
  state.run = async (workspace, { turn }) => {
    assert.equal(workspace, cwd);
    native(turn, 'legacy-codex');
    return { text:'Finished.',sessionId:'legacy-codex' };
  };
  await delivery.next();
  assert.equal(row(work.reportId).worktree, cwd);
  const restarted = (await reopen()).delivery;
  assert.equal(restarted.revise({ reportId: work.ticketKey, note:'Keep the existing work.' }).status, 'queued');
  await restarted.next();
  assert.equal(row(work.reportId).state, 'in_review');
  assert.equal(state.turns.at(-1).turn.sessionId, 'legacy-codex');
  assert.deepEqual(restarted.ticketDetail(work.ticketKey).sessions.map(session => session.cwd), [cwd]);
});

test('work after a verified directory-only migration runs in the new directory while history keeps the old paths', async t => {
  const { root, repo, state, registry, delivery, input, row } = await fixture(t);
  state.run = async (workspace, { turn }) => {
    if (state.turns.length === 1) {
      native(turn, 'before-directory-migration');
      return { text: 'The requested value still needs correction.', sessionId: 'before-directory-migration' };
    }
    assert.equal(turn.sessionId, null, 'moving the checkout must not resume a native context tied to the old cwd');
    native(turn, 'after-directory-migration');
    await writeFile(join(workspace, 'value.mjs'), 'export default 1;');
    return { text: 'Corrected the value in the verified new directory.', sessionId: 'after-directory-migration' };
  };
  const assigned = await delivery.dispatch(input);
  assert.equal(assigned.status, 'queued'); await delivery.next();
  assert.equal(row(assigned.reportId).state, 'in_review'); assert.equal(row(assigned.reportId).exit_confirmed, 1);
  const oldCheckout = row(assigned.reportId).checkout;
  assert.equal(JSON.parse(oldCheckout).workspace, repo);
  const taskRef = 'ticket:' + row(assigned.reportId).ticket_key;
  const oldSession = registry.sessions({ taskRef }).find(session => session.backend === 'codex');
  const workspace = registry.projectDirectory('eng'), destination = join(root, 'moved-repo');
  const moved = registry.migrateProject({ projectId: 'eng', expectedVersion: workspace.version,
    operationId: 'move-done-engineering', destination, mode: 'copy' });
  assert.equal(moved.status, 'ready', JSON.stringify(moved));
  assert.equal(moved.workspace.path, destination);
  assert.equal(row(assigned.reportId).checkout, oldCheckout, 'migration must not rewrite historical evidence');
  assert.equal(registry.sessions({ taskRef }).find(session => session.sessionRef === oldSession.sessionRef).cwd, repo);
  const next = await delivery.dispatch({ ...input, goal: 'Correct the value after the move', operationId: 'after-move' });
  assert.equal(next.status, 'queued'); await delivery.next();
  assert.equal(state.turns.length, 2); assert.equal(state.turns[1].workspace, destination);
  assert.equal(row(next.reportId).state, 'in_review');
  assert.equal(await readFile(join(repo, 'value.mjs'), 'utf8'), 'export default 0;', 'copy migration retains the original artifacts');
  assert.equal(await readFile(join(destination, 'value.mjs'), 'utf8'), 'export default 1;');
});

test('memory withdrawn while quota admission is awaiting does not enter the new native prompt or input artifact', { timeout: 10_000 }, async t => {
  const { state, registry, delivery, input, row } = await fixture(t);
  const employeeId = delivery.team.resolveRecipient({ role: 'engineer' }).employeeId;
  for (const [memoryId, text] of [['withdrawn', 'WITHDRAWN_DURING_ENGINEERING_QUOTA'], ['current', 'CURRENT_ENGINEERING_NOTE']]) {
    assert.equal(delivery.team.memories.record({ employeeId, memoryId, projectId: 'eng', text,
      sourceRef: 'owner:' + memoryId, sourceDigest: hash(memoryId), validUntil: state.at + 60_000 }).status, 'recorded');
  }
  let entered, release;
  const waiting = new Promise(resolve => { entered = resolve; });
  const barrier = new Promise(resolve => { release = resolve; });
  state.quota = async () => { entered(); await barrier; };
  state.run = async (workspace, { turn }) => {
    native(turn, 'post-quota-engineer');
    await writeFile(join(workspace, 'value.mjs'), 'export default 1;');
    return { text: 'Completed with current advisory context.', sessionId: 'post-quota-engineer' };
  };
  const assigned = await delivery.dispatch(input); assert.equal(assigned.status, 'queued');
  assert.match(row(assigned.reportId).employee_snapshot, /WITHDRAWN_DURING_ENGINEERING_QUOTA/);
  const executing = delivery.next(); await waiting;
  try { delivery.team.memories.withdraw({ employeeId, memoryId: 'withdrawn' }); } finally { release(); }
  await executing;
  assert.equal(row(assigned.reportId).state, 'in_review'); assert.equal(state.turns.length, 1);
  assert.doesNotMatch(state.turns[0].prompt, /WITHDRAWN_DURING_ENGINEERING_QUOTA/);
  assert.match(state.turns[0].prompt, /CURRENT_ENGINEERING_NOTE/);
  const taskRef = 'ticket:' + row(assigned.reportId).ticket_key;
  const execution = registry.sessions({ taskRef }).find(item => item.backend === 'codex');
  const saved = registry.artifacts({ sessionRef: execution.sessionRef }).find(item => item.relativePath.includes('/input-'));
  assert.ok(saved); const material = registry.readArtifact(saved.id);
  assert.equal(material.status, 'read'); assert.doesNotMatch(material.content, /WITHDRAWN_DURING_ENGINEERING_QUOTA/);
  assert.match(material.content, /CURRENT_ENGINEERING_NOTE/);
});

test('patrol correlation IDs are not misinterpreted as accepted WorkRequest IDs', async t => {
  const { repo, state, registry, delivery, input, row } = await fixture(t);
  state.run = async (workspace, { turn }) => {
    native(turn, 'patrol-correlation-session');
    await writeFile(join(workspace, 'value.mjs'), 'export default 1;');
    return { text: 'Completed the patrol-related work.', sessionId: 'patrol-correlation-session' };
  };
  // Patrol stores a Goal/Commitment ID for traceability, not a WorkRequest.
  const assigned = await delivery.dispatch({ ...input, parentRequestId: 'goal-or-commitment' });
  assert.equal(assigned.status, 'queued');
  assert.equal(await delivery.next(), true);
  assert.equal(row(assigned.reportId).state, 'in_review');
  const nativeSession = registry.sessions({taskRef:'ticket:' + row(assigned.reportId).ticket_key}).find(item=>item.backend==='codex');
  assert.ok(nativeSession);
  assert.equal(nativeSession.workRequestId,null,'ambient goal correlation does not invent a WorkRequest acceptance');
  assert.equal(state.turns.length,1);
});

test('failed engineering native execution retains bounded raw stdout outside the Git checkout', async t => {
  const { repo, state, registry, delivery, input, row } = await fixture(t);
  const nativeText='{"type":"thread.started","thread_id":"partial-native"}';
  state.run=async (_workspace,{turn})=>{
    native(turn,'partial-native');
    throw new Error('provider exited with an incomplete result');
  };
  const assigned=await delivery.dispatch({...input,goal:'Save a failed attempt without replay'});
  assert.equal(assigned.status,'queued');
  await delivery.next();
  assert.equal(row(assigned.reportId).state,'blocked');
  const artifacts=registry.artifacts({taskRef:'ticket:' + row(assigned.reportId).ticket_key});
  const raw=artifacts.find(item=>item.relativePath.endsWith('/native-output.txt'));
  assert.ok(raw,'the invocation callback provides native stdout even if the provider fails');
  assert.ok(!raw.path.startsWith(repo+'/'),'the raw log must stay outside the repository');
  assert.match(registry.readArtifact(raw.id).content,/turn.completed/);
  assert.ok(registry.sessions({taskRef:'ticket:' + row(assigned.reportId).ticket_key}).some(item=>item.state==='unknown'));
});

test('Git filenames beginning with spaces cannot bypass asynchronous or synchronous artifact digests',async t=>{
  const {repo}=await fixture(t),name=' important.mjs';
  await writeFile(join(repo,name),'export default 1;\n');
  execFileSync('git',['-C',repo,'add',name]);
  execFileSync('git',['-C',repo,'-c','user.name=fixture','-c','user.email=fixture@example.invalid','commit','-qm','extra']);
  const beforeAsync=await engineeringArtifactDigest(repo),beforeSync=engineeringArtifactDigestSync(repo);
  assert.equal(beforeAsync,beforeSync);
  await writeFile(join(repo,name),'export default 2;\n');
  const afterAsync=await engineeringArtifactDigest(repo),afterSync=engineeringArtifactDigestSync(repo);
  assert.equal(afterAsync,afterSync);
  assert.notEqual(afterAsync,beforeAsync);
});

test('a revision resumes the task session the registry recorded; a changed guard starts a successor with the last account', async t => {
  const { state, registry, delivery, input, row } = await fixture(t);
  state.run = async (workspace, { turn }) => {
    native(turn, 'task-session');
    await writeFile(join(workspace, 'value.mjs'), 'export default 1;');
    return { text: 'Set the value to 1.', sessionId: 'task-session' };
  };
  const assigned = await delivery.dispatch(input); await delivery.next();
  assert.equal(row(assigned.reportId).state, 'in_review');
  const taskRef = 'ticket:' + row(assigned.reportId).ticket_key;
  const first = registry.sessions({ taskRef }).find(item => item.backend === 'codex');
  assert.ok(delivery.revise({ reportId: assigned.reportId, note: 'Also export a name.' }));
  state.run = async (_workspace, { turn, prompt }) => {
    assert.equal(turn.sessionId, 'task-session');
    assert.match(prompt, /老板的话：Also export a name\./);
    assert.doesNotMatch(prompt, /你上一轮交回的说明/);
    return { text: 'Added the name.', sessionId: 'task-session' };
  };
  await delivery.next();
  assert.deepEqual([row(assigned.reportId).state, row(assigned.reportId).attempt], ['in_review', 2], row(assigned.reportId).detail);
  let sessions = registry.sessions({ taskRef }).filter(item => item.backend === 'codex');
  assert.equal(sessions.length, 1, 'no second session for the same task');
  assert.equal(sessions[0].sessionRef, first.sessionRef);
  assert.deepEqual(sessions[0].uses.map(use => [use.attempt, use.receipt?.outcome]), [[1, 'completed'], [2, 'completed']]);

  // New advisory memory changes the session guard: the registry opens a successor, and the agent gets the last account.
  const recorded = delivery.team.memories.record({ employeeId: row(assigned.reportId).employee_id, projectId: 'eng',
    text: 'Prefer small commits.', sourceRef: 'fixture', sourceDigest: 'a'.repeat(64), validUntil: state.at + 86_400_000 });
  assert.equal(recorded.status, 'recorded', JSON.stringify(recorded));
  assert.ok(delivery.revise({ reportId: assigned.reportId, note: 'Rename it.' }));
  state.run = async (_workspace, { turn, prompt }) => {
    assert.equal(turn.sessionId, null);
    assert.match(prompt, /## 你上一轮交回的说明\n.*Added the name\./s);
    native(turn, 'successor-session');
    return { text: 'Renamed.', sessionId: 'successor-session' };
  };
  await delivery.next();
  assert.deepEqual([row(assigned.reportId).state, row(assigned.reportId).attempt], ['in_review', 3], row(assigned.reportId).detail);
  sessions = registry.sessions({ taskRef }).filter(item => item.backend === 'codex');
  assert.equal(sessions.length, 2);
  assert.equal(sessions.find(item => item.nativeSessionId === 'successor-session').predecessorSessionRef, first.sessionRef);
});

test('a prepared pre-ticket engineering operation launches after upgrading the same database', async t => {
  const { repo, state, registry, delivery, input, row, reopen } = await fixture(t);
  const assigned = await delivery.dispatch(input);
  const job = row(assigned.reportId);
  const operationId = 'engineering:' + assigned.reportId + ':1';
  const prepared = registry.beginSession({ operationId, employeeId: job.employee_id, scopeKind: 'project',
    projectId: job.project_id, taskRef: 'engineering:' + assigned.reportId, executionRef: operationId, attempt: 1,
    backend: 'codex', cwd: repo, mode: 'auto', contextDigest: hash('the old work context') });
  assert.equal(prepared.status, 'ready', JSON.stringify(prepared));
  state.storage.db.prepare('UPDATE engineering_delivery SET ticket_key=NULL WHERE report_id=?').run(assigned.reportId);

  const restarted = await reopen();
  assert.equal(row(assigned.reportId).ticket_key, assigned.ticketKey);
  assert.equal(await restarted.delivery.next(), true);
  assert.equal(row(assigned.reportId).state, 'in_review', row(assigned.reportId).detail);
  assert.equal(state.turns.length, 1);
  const use = state.storage.db.prepare('SELECT payload,state FROM workspace_session_uses WHERE operation_id=?').get(operationId);
  assert.equal(JSON.parse(use.payload).taskRef, 'ticket:' + assigned.ticketKey);
  assert.equal(use.state, 'finished');
});

test('a restarted engineering DSH turn polls by session and finishes its original attempt', async t => {
  const { state, registry, delivery, input, row, reopen } = await fixture(t);
  const controller = new AbortController();
  const checkpoint = { afterSeq: 42, promptDigest: hash('the exact submitted prompt') };
  state.run = async (_workspace, { turn }) => {
    turn.onNative({ backend: 'dsh', cwd: turn.cwd, nativeSessionId: 'native-engineering', capabilities });
    turn.onDshTurn(checkpoint);
    controller.abort();
    throw controller.signal.reason;
  };
  const assigned = await delivery.dispatch({ ...input, session: { mode: 'new', tool: 'dsh' } });
  assert.equal(await delivery.next(controller.signal), true);
  assert.equal(row(assigned.reportId).state, 'running');
  assert.equal(row(assigned.reportId).worker_pid, null);
  assert.equal(registry.sessionForOperation('engineering:' + assigned.reportId + ':1').nativeSessionId, 'native-engineering');

  let observed;
  let checks = 0;
  state.observeDsh = (sessionId, saved) => {
    assert.equal(sessionId, 'native-engineering');
    assert.deepEqual(saved, checkpoint);
    checks++;
    return observed;
  };
  let restarted = await reopen();
  assert.equal(await restarted.delivery.next(), true);
  assert.equal(row(assigned.reportId).wait_reason, 'dsh_status_unavailable', row(assigned.reportId).detail);
  state.at += 5_001;
  observed = { state: 'running' };
  assert.equal(await restarted.delivery.next(), true);
  assert.equal(restarted.delivery.board({})[0].statusNote, 'DSH 还在跑');
  state.at += dshReceiptBackoffMs[1]+1;
  observed = { state: 'completed', text: '这是本轮工程交回。' };
  restarted = await reopen();
  assert.equal(await restarted.delivery.next(), true);
  assert.equal(row(assigned.reportId).state, 'in_review', row(assigned.reportId).detail);
  assert.match(row(assigned.reportId).detail, /这是本轮工程交回/);
  const use = restarted.registry.sessionForOperation('engineering:' + assigned.reportId + ':1').uses[0];
  assert.equal(use.receipt.outcome, 'completed');
  assert.equal(restarted.registry.readArtifact(use.receipt.outputRef).content, observed.text);
  assert.equal(row(assigned.reportId).attempt, 1);
  assert.equal(state.turns.length, 1);
  assert.equal(checks, 3);
  assert.equal(await restarted.delivery.next(), false);
});


test('a new desktop DSH ticket joins the project and DSH owns the checkout', async t => {
  const {repo,state,delivery,input,row}=await fixture(t);
  const calls=[];
  const checkout=join(repo,'.agents','worktrees','dsh-fixture');
  let observedWorktree;
  state.dshWorktreeDesktop={
    async workspaceFor(path){assert.equal(path,repo);return 'project-workspace';},
    async create(target){assert.deepEqual(target,{workspaceId:'project-workspace'});return 'desktop-session';},
    async requestWorktree(sessionId,base){
      calls.push('request');assert.equal(sessionId,'desktop-session');
      assert.equal(base,execFileSync('git',['-C',repo,'rev-parse','HEAD'],{encoding:'utf8'}).trim());
      observedWorktree={path:checkout,branch:'dsh-fixture',baseCommit:base,repositoryRoot:repo};
    },
    async worktree(){return observedWorktree;},
    async prompt(sessionId,text){
      calls.push('prompt');assert.match(text,/DSH 会在首条消息执行前进入自己的工作树/);
      assert.equal((await readdir(repo)).includes('.worktrees'),false);
      if (calls.filter(item=>item==='prompt').length===1) {
        await mkdir(join(repo,'.agents','worktrees'),{recursive:true});
        execFileSync('git',['-C',repo,'worktree','add','-b','dsh-fixture',checkout,observedWorktree.baseCommit]);
      }
      await writeFile(join(checkout,'value.mjs'),'export default 1;');
      return {text:'Implemented in the DSH checkout.',sessionId};
    },
  };
  state.run=(cwd,{agent,prompt,signal,turn})=>runAgentSession({agent,cwd,prompt,signal,mode:'engineering',turn,connectDesktop:async()=>state.dshWorktreeDesktop});
  const job=await delivery.dispatch({...input,workspace:'worktree',session:{mode:'new',tool:'dsh'}});
  assert.equal(job.status,'queued');
  assert.ok(await delivery.next());
  const saved=row(job.reportId);
  assert.equal(saved.state,'in_review',saved.detail);
  assert.equal(saved.worktree,checkout);
  // DSH allocated dsh-fixture; the ticket's planned branch was never created, so the record names the real one.
  assert.equal(JSON.parse(saved.goal).branch,'dsh-fixture');
  assert.match(saved.detail,/分支 dsh-fixture/);
  assert.equal(delivery.ticketDetail(job.ticketKey).branch,'dsh-fixture');
  assert.equal(await readFile(join(repo,'value.mjs'),'utf8'),'export default 0;');
  assert.deepEqual(calls,['request','prompt']);
  const session=delivery.projectSessions('eng').sessions.find(item=>item.nativeSessionId==='desktop-session');
  assert.equal(session.cwd,checkout);
  assert.equal(delivery.revise({reportId:job.reportId,note:'Continue on the same branch.'}).status,'queued');
  assert.ok(await delivery.next());
  assert.equal(row(job.reportId).state,'in_review',row(job.reportId).detail);
  assert.deepEqual(calls,['request','prompt','prompt']);
  assert.equal(row(job.reportId).worktree,checkout);
  assert.equal(delivery.ticketDetail(job.ticketKey).branch,'dsh-fixture');
});

test('a blocked DSH ticket rebinds the checkout its retained session restored', async t => {
  const {repo,state,delivery,input,row}=await fixture(t);
  const checkout=join(repo,'.agents','worktrees','dsh-recovered');
  const base=execFileSync('git',['-C',repo,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
  const calls=[];
  let restored;
  const desktop={
    async workspaceFor(){return 'project-workspace';},
    async create(){return 'desktop-session';},
    async requestWorktree(){calls.push('request');throw new Error('forge unavailable');},
    async worktree(){calls.push('worktree');return restored;},
    async prompt(sessionId){calls.push('prompt');assert.equal(sessionId,'desktop-session');
      return {text:'Implemented after restoring the worktree.',sessionId};},
  };
  state.dshWorktreeDesktop=desktop;
  state.run=(cwd,{agent,prompt,signal,turn})=>runAgentSession({agent,cwd,prompt,signal,mode:'engineering',turn,connectDesktop:async()=>desktop});
  const job=await delivery.dispatch({...input,workspace:'worktree',session:{mode:'new',tool:'dsh'}});
  assert.equal(await delivery.next(),true);
  // The first worktree request failed after DSH retained the session: the ticket is blocked and no checkout is saved.
  assert.equal(row(job.reportId).state,'blocked',row(job.reportId).detail);
  assert.equal(row(job.reportId).worktree,null);

  // The Owner restores the worktree in DSH, then asks for the change; the retained session is resumed without an expected path.
  await mkdir(join(repo,'.agents','worktrees'),{recursive:true});
  execFileSync('git',['-C',repo,'worktree','add','-b','dsh-recovered',checkout,base]);
  restored={path:checkout,branch:'dsh-recovered',baseCommit:base,repositoryRoot:repo};
  assert.equal(delivery.revise({reportId:job.reportId,note:'Continue after restoring the worktree.'}).status,'queued');
  assert.equal(await delivery.next(),true);
  const saved=row(job.reportId);
  assert.equal(saved.state,'in_review',saved.detail);
  assert.equal(saved.worktree,checkout);
  assert.equal(JSON.parse(saved.goal).branch,'dsh-recovered');
  assert.match(saved.detail,/分支 dsh-recovered/);
  assert.equal(delivery.ticketDetail(job.ticketKey).branch,'dsh-recovered');
  assert.deepEqual(calls,['request','worktree','prompt','worktree']);
});

test('Desktop DSH capability refusal keeps the ticket prompt out of the primary checkout', async t => {
  const {repo,state,delivery,input,row}=await fixture(t);
  state.dshWorktreeDesktop={
    workspaceFor:async()=> 'project-workspace',
    create:async()=> 'desktop-session',
    requestWorktree:async()=>{throw new Error('forge unavailable');},
    worktree:async()=>undefined,
    prompt:async()=>assert.fail('A task was submitted after the native worktree request was refused'),
  };
  state.run=(cwd,{agent,prompt,signal,turn})=>runAgentSession({agent,cwd,prompt,signal,mode:'engineering',turn,connectDesktop:async()=>state.dshWorktreeDesktop});
  const job=await delivery.dispatch({...input,workspace:'worktree',session:{mode:'new',tool:'dsh'}});
  assert.equal(job.status,'queued');
  assert.ok(await delivery.next());
  assert.equal(row(job.reportId).state,'blocked');
  assert.equal(row(job.reportId).worktree,null);
  assert.equal((await readdir(repo)).includes('.worktrees'),false);
});

test('Done on an aborted DSH Desktop turn stays unconfirmed until confirmStopped', async t => {
  const { state, registry, delivery, input, row } = await fixture(t);
  let nativeReady;
  const native = new Promise(resolve => { nativeReady = resolve; });
  state.run = async (_workspace, { turn, signal }) => {
    turn.onNative({ backend: 'dsh', cwd: turn.cwd, nativeSessionId: 'native-done', capabilities });
    nativeReady();
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  };
  const assigned = await delivery.dispatch({ ...input, session: { mode: 'new', tool: 'dsh' } });
  const running = delivery.next();
  await native;
  assert.equal(delivery.close({ reportId: assigned.reportId }), true);
  assert.equal(await running, true);
  let current = row(assigned.reportId);
  assert.deepEqual([current.state, current.exit_confirmed], ['done', 0],
    'an aborted HTTP wait is not proof that the desktop worker stopped');
  const use = registry.sessionForOperation('engineering:' + assigned.reportId + ':1').uses[0];
  assert.notEqual(use.state, 'finished', 'the unknown desktop session is not released');
  assert.notEqual(use.receipt?.outcome, 'completed');

  const added = delivery.revise({ reportId: assigned.reportId, note: '桌面停了再改' });
  assert.equal(added.status, 'pending', 'the add waits for the backend stop to be confirmed');
  current = row(assigned.reportId);
  assert.deepEqual([current.state, current.attempt], ['done', 1]);
  assert.match(current.pending_notes, /桌面停了再改/);

  assert.equal(delivery.confirmStopped({ reportId: assigned.reportId, attempt: 1 }), true);
  current = row(assigned.reportId);
  assert.deepEqual([current.state, current.exit_confirmed, current.attempt], ['queued', 0, 2]);
  assert.equal(delivery.ticketDetail(assigned.ticketKey).generation, 2);
});

test('a rolled-back owner command cannot stop the native engineering attempt', async t => {
  for (const action of ['cancel','close']) await t.test(action, async t => {
    const { g, state, delivery, input, row } = await fixture(t);
    let ready;
    const started = new Promise(resolve => { ready = resolve; });
    let runtimeSignal;
    state.run = async (_workspace, { turn, signal }) => {
      native(turn, 'native-rollback-' + action);
      runtimeSignal = signal;
      ready();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('fixture worker exited'), {processExited:true}));
      }, {once:true}));
    };
    const work = await delivery.dispatch(input);
    const running = delivery.next();
    await started;
    const command = () => action==='cancel'
      ? delivery.cancel({reportId:work.reportId,attempt:1})
      : delivery.close({reportId:work.reportId});
    assert.throws(() => g.departmentTransaction(() => {
      assert.equal(command(), true);
      assert.equal(runtimeSignal.aborted, false, 'the native signal cannot precede commit');
      throw new Error('rollback owner command receipt');
    }), /rollback owner command receipt/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(row(work.reportId).state, 'running');
    assert.equal(executionAttempt(state.storage.db, 'owner', 'engineering:' + work.reportId + ':1').revoked_at, null);
    assert.equal(runtimeSignal.aborted, false, 'the aborted database transaction must not kill a running attempt');
    assert.equal(g.departmentTransaction(command), true);
    assert.equal(await running, true);
    assert.equal(runtimeSignal.aborted, true);
    assert.deepEqual([row(work.reportId).state,row(work.reportId).exit_confirmed], [action==='cancel'?'cancelled':'done',1]);
  });
});

test('a cancelled desktop turn holds its work across restart until an exact stop is observed, without promoting the late result', async t => {
  const { state, registry, delivery, input, row, reopen } = await fixture(t);
  let observed;
  let started;
  const checkpoint = { afterSeq: 12, promptDigest: hash('cancelled turn') };
  const ready = new Promise(resolve => { started = resolve; });
  state.observeDsh = async (id, anchor) => {
    assert.equal(id, 'native-cancel');
    assert.deepEqual(anchor, checkpoint);
    return observed;
  };
  state.run = async (_workspace, { turn, signal }) => {
    turn.onNative({ backend: 'dsh', cwd: turn.cwd, nativeSessionId: 'native-cancel', capabilities });
    turn.onDshTurn(checkpoint);
    started();
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  };
  const work = await delivery.dispatch({ ...input, session: { mode: 'new', tool: 'dsh' } });
  const running = delivery.next();
  await ready;
  assert.equal(delivery.cancel({ reportId: work.reportId, attempt: 2 }), false);
  assert.equal(delivery.cancel({ reportId: work.reportId, attempt: 1 }), true);
  await running;
  const attempt = () => state.storage.db.prepare('SELECT state,finished_at FROM engineering_delivery_attempts WHERE report_id=?').get(work.reportId);
  const use = (source=registry) => source.sessionForOperation('engineering:' + work.reportId + ':1').uses[0];
  assert.deepEqual([row(work.reportId).state, row(work.reportId).exit_confirmed], ['draining', 0]);
  assert.equal(attempt().finished_at, null);
  assert.equal(use().state, 'unknown');
  assert.equal(await delivery.next(), false, 'a missing observation is not an exit');
  const restarted=await reopen();
  assert.deepEqual([row(work.reportId).state,row(work.reportId).exit_confirmed],['draining',0]);
  assert.equal(use(restarted.registry).state,'unknown');
  observed = { state: 'completed', text: 'Late reply must not be accepted' };
  state.at += 6_000;
  await restarted.delivery.next();
  assert.deepEqual([row(work.reportId).state, row(work.reportId).exit_confirmed], ['cancelled', 1]);
  assert.equal(attempt().state, 'cancelled');
  assert.equal(attempt().finished_at, state.at);
  assert.equal(use(restarted.registry).state, 'finished');
  assert.notEqual(use(restarted.registry).receipt?.outcome, 'completed');
  assert.equal(row(work.reportId).artifact_digest, null);
  assert.equal(state.turns.length, 1);
  assert.equal(await restarted.delivery.next(), false);
});

test('an exact DSH receipt is probed finitely across a restart and can be rechecked without replay', async t => {
  const { state, delivery, input, row, reopen } = await fixture(t);
  const checkpoint={afterSeq:42,promptDigest:hash('one native receipt')};
  let checks=0, observed;
  state.run=async (workspace,{turn})=>{
    turn.onNative({backend:'dsh',cwd:turn.cwd,nativeSessionId:'native-bounded',capabilities});
    turn.onDshTurn(checkpoint);
    await writeFile(join(workspace,'value.mjs'),'export default 3;');
    throw new Error('fixture disconnected after admission');
  };
  state.observeDsh=async (nativeId,exact)=>{
    assert.equal(nativeId,'native-bounded');
    assert.deepEqual(exact,checkpoint);
    checks++;
    return observed;
  };
  const work=await delivery.dispatch({...input,session:{mode:'new',tool:'dsh'}});
  await delivery.next();
  assert.equal(row(work.reportId).state,'awaiting_worker');
  assert.equal(checks,0);
  const operation=`engineering:${work.reportId}:1`;
  state.at+=5_000;
  await delivery.next();
  const first=delivery.ticketDetail(work.ticketKey).receiptCheck;
  assert.equal(first.automaticChecks,1);
  assert.equal(first.lastEvidence,'unavailable');
  const restarted=await reopen();
  assert.deepEqual(restarted.delivery.ticketDetail(work.ticketKey).receiptCheck,first);
  assert.equal(await restarted.delivery.next(),false);
  assert.equal(checks,1,'restart must not reset due time or automatically read again');
  for (const delay of dshReceiptBackoffMs) {
    state.at+=delay;
    assert.equal(await restarted.delivery.next(),true);
  }
  assert.equal(checks,dshReceiptBackoffMs.length+1);
  const exhausted=restarted.delivery.ticketDetail(work.ticketKey);
  assert.equal(exhausted.status,'blocked');
  assert.equal(exhausted.receiptCheck.nextCheckAt,null);
  assert.equal(exhausted.receiptCheck.lastEvidence,'unavailable');
  assert.equal(row(work.reportId).exit_confirmed,0);
  assert.equal(executionAttempt(state.storage.db,'owner',operation).state,'unknown');
  assert.equal(restarted.registry.sessionForOperation(operation).uses[0].state,'unknown');
  state.at+=48*60*60_000;
  assert.equal(await restarted.delivery.next(),false);
  assert.equal(checks,dshReceiptBackoffMs.length+1,'time alone never retries or settles the old work');
  assert.deepEqual(await restarted.delivery.recheckDshReceipt({reportId:work.ticketKey,attempt:2}),{ok:false});
  observed={state:'completed',text:'Verified exact final engineering delivery.'};
  const repaired=await restarted.delivery.recheckDshReceipt({reportId:work.ticketKey,attempt:1});
  assert.equal(repaired.ok,true);
  assert.equal(repaired.receiptCheck.lastEvidence,'terminal_output');
  assert.equal(repaired.receiptCheck.automaticChecks,dshReceiptBackoffMs.length+1);
  assert.equal(row(work.reportId).state,'in_review');
  assert.equal(restarted.registry.sessionForOperation(operation).uses[0].state,'finished');
  assert.equal(state.turns.length,1);
  assert.deepEqual(await restarted.delivery.recheckDshReceipt({reportId:work.ticketKey,attempt:1}),{ok:false});
  assert.equal(checks,dshReceiptBackoffMs.length+2);
});

test('a Done ticket can settle the old exact native exit without adopting its late text', async t => {
  const {state,delivery,input,row,registry}=await fixture(t);
  const checkpoint={afterSeq:12,promptDigest:hash('old done execution')};
  state.run=async (_workspace,{turn})=>{
    turn.onNative({backend:'dsh',cwd:turn.cwd,nativeSessionId:'native-done-receipt',capabilities});
    turn.onDshTurn(checkpoint);
    throw new Error('fixture disconnected after submit');
  };
  state.observeDsh=async (native,saved)=>{
    assert.equal(native,'native-done-receipt');
    assert.deepEqual(saved,checkpoint);
    return {state:'completed',text:'late result must not be credited'};
  };
  const work=await delivery.dispatch({...input,session:{mode:'new',tool:'dsh'}});
  assert.equal(await delivery.next(),true);
  assert.equal(delivery.close({reportId:work.reportId}),true);
  assert.deepEqual([row(work.reportId).state,row(work.reportId).exit_confirmed],['done',0]);
  assert.equal(await delivery.next(),true);
  const stopped=registry.sessionForOperation(`engineering:${work.reportId}:1`).uses[0];
  assert.deepEqual([row(work.reportId).state,row(work.reportId).exit_confirmed],['done',1]);
  assert.equal(stopped.state,'finished');
  assert.notEqual(stopped.receipt.outcome,'completed');
  assert.equal(row(work.reportId).artifact_digest,null);
  assert.equal(state.turns.length,1);
});

test('a recovered journal reply only releases a revoked engineering operation; it never becomes the handback', async t => {
  const { state, delivery, input, row, reopen } = await fixture(t);
  const controller = new AbortController();
  const checkpoint = { afterSeq: 22, promptDigest: hash('revoked original turn') };
  state.run = async (_workspace, { turn }) => {
    turn.onNative({ backend: 'dsh', cwd: turn.cwd, nativeSessionId: 'revoked-engineering', capabilities });
    turn.onDshTurn(checkpoint);
    controller.abort();
    throw controller.signal.reason;
  };
  const work = await delivery.dispatch({ ...input, session: { mode: 'new', tool: 'dsh' } });
  assert.equal(await delivery.next(controller.signal), true);
  const operation = 'engineering:' + work.reportId + ':1';
  assert.equal(revokeExecution(state.storage.db, 'owner', operation, state.at), true);
  state.observeDsh = async (_native, saved) => {
    assert.deepEqual(saved, checkpoint);
    return { state: 'completed', text: 'fenced reply not admitted' };
  };
  const restarted = await reopen();
  assert.equal(await restarted.delivery.next(), true);
  assert.equal(row(work.reportId).state, 'blocked');
  assert.doesNotMatch(row(work.reportId).detail, /fenced reply not admitted/);
  assert.equal(row(work.reportId).artifact_digest, null);
  assert.equal(executionAttempt(state.storage.db, 'owner', operation).state, 'stopped');
  assert.equal(restarted.registry.sessionForOperation(operation).uses[0].receipt.reason, 'execution_revoked');
  assert.equal(state.turns.length, 1);
});

test('the local runner does not claim exit before a SIGTERM-handling child actually closes', { skip: process.platform==='win32' }, async t => {
  const root=await mkdtemp(join(tmpdir(),'perpetua-terminal-fixture-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const bin=join(root,'fake-codex'), evidence=join(root,'closed.txt');
  await writeFile(bin,`#!/usr/bin/env node\nconst fs=require('node:fs');\nprocess.on('SIGTERM',()=>setTimeout(()=>{fs.writeFileSync(${JSON.stringify(evidence)},'closed');process.exit(0);},100));\nconsole.log(JSON.stringify({type:'thread.started',thread_id:'cancellation-proof'}));\nsetInterval(()=>{},1000);\n`);
  await chmod(bin,0o700);
  const controller=new AbortController();
  const returned=runAgentSession({agent:{kind:'codex',bin},mode:'engineering',cwd:root,prompt:'fixture only',signal:controller.signal,
    timeoutMs:3_000,turn:{sessionId:null,onNative:()=>controller.abort()}}).catch(error=>error);
  const error=await returned;
  assert.equal(processExited(error),true);
  assert.equal(await readFile(evidence,'utf8'),'closed','exit evidence is recorded after a verified close');
});

test('explicit main checkout records new nested and modified files, without blaming pre-existing dirty files', async t => {
  const { repo, state, delivery, input } = await fixture(t);
  await writeFile(join(repo, 'unrelated-local.txt'), 'already existed');
  state.run = async (workspace, { turn }) => {
    native(turn, 'native-main-artifact');
    await mkdir(join(workspace, 'new folder'));
    await writeFile(join(workspace, 'new folder', 'new note.txt'), 'new');
    await writeFile(join(workspace, 'value.mjs'), 'export default 1;');
    return 'Implemented.';
  };
  const work = await delivery.dispatch(input);
  assert.equal(await delivery.next(), true);
  assert.deepEqual(delivery.ticketDetail(work.ticketKey).changedFiles, ['new folder/new note.txt', 'value.mjs']);
});

test('a held checkout does not spend quota or start an engineering attempt; admission binds one cost receipt before native execution', async t => {
  const { repo, state, delivery, input, row, reopen } = await fixture(t);
  state.autoStart=false; // Inspect the committed claim before the fixture announces native activity.
  const held = beginExecution(state.storage.db, { ownerId: 'owner', domain: 'lab', taskId: 'lab-holding-checkout',
    operationId: 'prior-native-run', lane: 'legacy', inputVersion: '1', now: state.at,
    resources: [{ kind: 'write_path', key: repo }] });
  assert.equal(held.status, 'committed');
  const work = await delivery.dispatch(input);
  const operation = 'engineering:' + work.reportId + ':1';
  const costs = () => state.storage.db.prepare("SELECT id,state FROM department_calls WHERE role='engineering'").all();
  assert.equal(await delivery.next(), true);
  const waiting = row(work.reportId);
  assert.deepEqual([waiting.state, waiting.attempt_count, waiting.wait_reason], ['awaiting_resource', 0, 'execution_resource_busy']);
  assert.deepEqual(costs(), []);
  assert.equal(executionAttempt(state.storage.db, 'owner', operation), undefined);
  assert.equal(state.turns.length, 0);

  const reopened = await reopen();
  assert.equal(recordExecution(state.storage.db, 'owner', 'prior-native-run', { kind: 'stopped', now: state.at,
    evidenceRef: 'fixture-workspace-holder-exited' }).status, 'recorded');
  state.at += 6_000;
  state.run = async (workspace, { turn }) => {
    const attempt = executionAttempt(state.storage.db, 'owner', operation);
    const domain = state.storage.db.prepare('SELECT attempt,state FROM engineering_delivery_attempts WHERE report_id=?').get(work.reportId);
    assert.equal(attempt.state, 'launch_committed');
    assert.equal(costs().length, 1);
    assert.equal(attempt.cost_ref, costs()[0].id);
    assert.equal(costs()[0].state, 'held');
    assert.equal(domain.state, 'running');
    assert.equal(domain.attempt, 1);
    native(turn, 'one-admitted-operation');
    assert.equal(executionAttempt(state.storage.db, 'owner', operation).state,'launch_committed');
    turn.started?.();
    assert.equal(executionAttempt(state.storage.db, 'owner', operation).state,'running');
    await writeFile(join(workspace, 'value.mjs'), 'export default 1;');
    return 'Done.';
  };
  assert.equal(await reopened.delivery.next(), true);
  assert.equal(row(work.reportId).state, 'in_review', row(work.reportId).detail);
  assert.equal(executionAttempt(state.storage.db, 'owner', operation).state, 'completed');
  assert.equal(costs().length, 1);
  assert.equal(costs()[0].state, 'settled');
  assert.equal(state.turns.length, 1);
});

test('a new DSH ticket waits for DSH Desktop before falling back to a Perpetua worktree', async t => {
  const {state,delivery,input,row}=await fixture(t);
  state.dshWorktreeDesktop=undefined;
  const seen=[];
  state.run=async cwd=>{seen.push(cwd);return 'Done.';};
  const job=await delivery.dispatch({...input,workspace:'worktree',session:{mode:'new',tool:'dsh'}});
  assert.equal(await delivery.next(),true);
  let saved=row(job.reportId);
  assert.equal(saved.state,'awaiting_resource',saved.detail);
  assert.equal(saved.wait_reason,'dsh_desktop_unavailable');
  assert.equal(JSON.parse(saved.goal).agentCheckout,'required','DSH may still own the checkout');
  assert.deepEqual(seen,[]);
  state.at+=3*60_000;
  assert.equal(await delivery.next(),true);
  saved=row(job.reportId);
  assert.equal(saved.state,'in_review',saved.detail);
  assert.equal(JSON.parse(saved.goal).ticketWorkspace,true,'after the wait it runs in a Perpetua worktree');
  assert.equal(seen.length,1);
});

test('a ticket closed mid-run and reopened adopts its next attempt instead of treating it as the revoked one', async t => {
  const { state, delivery, input, row } = await fixture(t);
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  state.run = async (_workspace, { turn, signal }) => {
    native(turn, 'native-closed-mid-run');
    ready();
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => {
      reject(Object.assign(new Error('fixture worker exited'), {processExited:true}));
    }, {once:true}));
  };
  const work = await delivery.dispatch(input);
  const running = delivery.next();
  await started;
  assert.equal(delivery.close({reportId:work.reportId}), true);
  assert.equal(await running, true);
  assert.notEqual(executionAttempt(state.storage.db, 'owner', 'engineering:' + work.reportId + ':1').revoked_at, null);
  assert.deepEqual([row(work.reportId).state,row(work.reportId).exit_confirmed], ['done',1]);
  state.run = async (_workspace, { turn }) => { native(turn, 'native-closed-mid-run'); return 'Reopened work is finished.\n状态：in_review'; };
  assert.ok(delivery.revise({reportId:work.reportId,note:'还有一处要改'}));
  assert.equal(await delivery.next(), true);
  assert.equal(row(work.reportId).attempt_count, 2);
  assert.equal(row(work.reportId).state, 'in_review', String(row(work.reportId).detail));
  assert.equal(executionAttempt(state.storage.db, 'owner', 'engineering:' + work.reportId + ':2').revoked_at, null);
});


test('an engineering launch intent and native ID cannot announce work before real adapter activity',async t=>{
  const {state,delivery,input}=await fixture(t);
  state.autoStart=false;
  let ready,allowStart,finish;
  const registered=new Promise(resolve=>{ready=resolve;});
  const begin=new Promise(resolve=>{allowStart=resolve;});
  const handback=new Promise(resolve=>{finish=resolve;});
  state.run=async (_workspace,{turn})=>{
    native(turn,'engineering-native-only'); ready();
    await begin; turn.started?.();
    await handback; return 'fixture work completed';
  };
  const work=await delivery.dispatch({...input,operationId:'exact-start-engineering'});
  const running=delivery.next();
  try {
  await registered;
  const queued=delivery.ticketDetail(work.ticketKey);
  assert.equal(queued.status,'todo');
  assert.equal(queued.events.filter(event=>event.kind==='start').length,0);
  assert.equal(queued.statusTimeline.filter(event=>event.to==='in_progress').length,0);
  allowStart();
  for(let i=0;i<100&&delivery.ticketDetail(work.ticketKey).status!=='in_progress';i++) await new Promise(r=>setTimeout(r,10));
  const active=delivery.ticketDetail(work.ticketKey);
  assert.equal(active.status,'in_progress');
  assert.equal(active.events.filter(event=>event.kind==='start').length,1);
  assert.equal(active.statusTimeline.filter(event=>event.to==='in_progress').length,1);
  } finally { allowStart();finish();await running; }
  assert.equal(delivery.ticketDetail(work.ticketKey).status,'in_review');
});

test('historical launch registration is not a start; an exact old result remains visible without inventing its start time',async t=>{
  const {state,delivery,input}=await fixture(t);
  const work=await delivery.dispatch({...input,operationId:'historical-activity-fixture'});
  await delivery.next();
  const db=state.storage.db,op='engineering:'+work.reportId+':1';
  assert.equal(executionAttempt(db,'owner',op).state,'completed');
  // Model a previous build: it recorded the final accepted receipt and a status transition
  // at registration, but not today's separate evidence of actual activity.
  db.prepare("DELETE FROM execution_evidence WHERE owner_id='owner' AND operation_id=? AND kind='running'").run(op);
  const detail=delivery.ticketDetail(work.ticketKey);
  assert.equal(detail.events.some(event=>event.kind==='start'),false);
  assert.ok(detail.events.some(event=>event.kind==='backfill'&&/有已核实的执行结果/.test(event.text)));
  assert.ok(detail.statusTimeline.some(event=>event.kind==='backfill'&&/登记了启动/.test(event.reason)));
  assert.ok(detail.events.some(event=>event.kind==='handback'));
  assert.equal(db.prepare("SELECT count(*) AS n FROM ticket_status_events WHERE owner_id='owner' AND ticket_key=? AND to_status='in_progress'")
    .get(work.ticketKey).n,1,'the audit row is not deleted');
});

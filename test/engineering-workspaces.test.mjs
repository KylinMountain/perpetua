import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { Storage } from '../dist/core/storage.js';
import { Governance } from '../dist/core/governance.js';
import { EngineeringDelivery, runCheck } from '../dist/core/engineering-delivery.js';
import { EngineeringPatrol } from '../dist/core/engineering.js';
import { engineeringArtifactDigest, engineeringArtifactDigestSync } from '../dist/core/engineering-context.js';
import { WorkspaceRegistry } from '../dist/core/workspace-registry.js';

const checkSource = "import test from 'node:test'; import assert from 'node:assert/strict'; import value from './value.mjs'; test('value',()=>assert.equal(value,1));";
const hash = text => createHash('sha256').update(text).digest('hex');
const capabilities = { persistent: true, historyReadable: true, resumable: true, openable: false };
const inside = (parent, child) => { const path = relative(parent, child); return path === '' || (!path.startsWith('..' + sep) && path !== '..' && !path.startsWith(sep)); };
const native = (turn, id) => turn.onNative?.({ backend: 'codex', cwd: turn.cwd, nativeSessionId: id, capabilities });
const scanned = (repo, id, at) => ({ workspace: repo, title: 'Engineering', lastActiveAt: at, sources: [], git: null,
  sessions: [{ tool: 'codex', sessionId: id, title: 'Owner conversation', lastActiveAt: at, path: repo }] });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'perpetua-engineering-workspaces-'));
  const repo = join(root, 'repo'), database = join(root, 'state.sqlite');
  await mkdir(repo);
  execFileSync('git', ['-C', repo, 'init', '-q']);
  await writeFile(join(repo, 'value.mjs'), 'export default 0;');
  await writeFile(join(repo, 'value.test.mjs'), checkSource);
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base']);
  const state = { storage: await Storage.open(database), at: Date.now(), turns: [], checks: [], discovered: [], quota: async () => {},
    run: async () => 'No change', check: runCheck };
  t.after(() => { state.storage.close(); return rm(root, { recursive: true, force: true }); });
  const now = () => state.at;
  const open = () => {
    const g = new Governance(state.storage, { now });
    const registry = new WorkspaceRegistry(state.storage.db, 'owner', { dataDirectory: join(root, 'data'), now });
    const delivery = new EngineeringDelivery(state.storage.db, g, 'owner', (kind = 'codex') => ({ kind, bin: 'fixture-' + kind }),
      kind => state.quota(kind), async (agent, workspace, prompt, signal, record, turn) => {
        turn.started?.();
        state.turns.push({ agent, workspace, prompt, turn });
        record('{"type":"turn.completed","usage":{"input_tokens":9,"output_tokens":4}}');
        return state.run(workspace, { agent, prompt, signal, turn });
      }, async (...args) => {
        const before = await engineeringArtifactDigest(args[0]);
        const result = await state.check(...args);
        const after = await engineeringArtifactDigest(args[0]);
        state.checks.push({ context: args[3], before, after, result });
        return result;
      }, now, { workspaces: registry, discover: async () => state.discovered,
        agentFor: kind => ({ kind, bin: 'fixture-' + kind }) });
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
  command('ActivateCharter', { purpose: 'Implement the bounded value change and preserve independent verification.', reportIntervalMs: 60_000 });
  command('SetBudget', { units: 30 });
  command('RecordProjectDirective', { kind: 'handover', payload: { department: 'engineering' } });
  const reopen = async () => {
    state.storage.close(); state.storage = await Storage.open(database);
    const recovered = open(); recovered.registry.recoverLaunching(); return recovered;
  };
  const input = { projectId: 'eng', goal: 'Make value equal 1', session: { mode: 'new', tool: 'codex' },
    workspace: 'main', check: 'value.test.mjs', operationId: 'engineering-request', requireOwnerReview: false };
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
  assert.ok(await delivery.setup({ projectId: 'eng', goal: 'Make value equal 1', check: 'value.test.mjs' }));
  const offered = delivery.overview('eng')[0].reportId;
  command('RecordProjectDirective', { kind: 'choose', sourceReportId: offered, payload: { optionId: 'continue' } });
  assert.ok(patrol.applyAnswers()); assert.ok(await delivery.next());
  assert.equal(row(offered).state, 'done'); assert.equal(state.turns.length, 1);
  const owned = registry.sessions({ taskRef: 'engineering:' + offered }).filter(item => item.backend === 'codex');
  assert.equal(owned.length, 1); assert.equal(owned[0].nativeSessionId, 'named-engineer-session');
  assert.equal(owned[0].employeeId, row(offered).employee_id);
  const history = registry.sessions().find(item => item.sessionRef === ambient.sessionRef);
  assert.equal(history.scopeKind, 'unassigned'); assert.equal(history.employeeId, null); assert.equal(history.taskRef, null);
  assert.equal(history.uses.length, 0); assert.equal(history.nativeSessionId, 'ambient-owner-session');
});

test('finite continuation resumes only its own indexed native session even when fresher ambient history appears', async t => {
  const { repo, state, registry, delivery, input, row } = await fixture(t);
  state.run = async (workspace, { turn }) => {
    native(turn, 'owned-finite-session');
    if (state.turns.length === 1) {
      assert.equal(turn.sessionId, null);
      return { text: 'First attempt retained the failing case.', sessionId: 'owned-finite-session' };
    }
    assert.equal(turn.sessionId, 'owned-finite-session');
    assert.equal(turn.context.previousAttempt.attempt, 1);
    assert.equal(turn.context.previousAttempt.evidence.passed, false);
    await writeFile(join(workspace, 'value.mjs'), 'export default 1;');
    return { text: 'Fixed the previous failing case.', sessionId: 'owned-finite-session' };
  };
  const assigned = await delivery.dispatch({ ...input, continuation: { maxAttempts: 3, expiresAt: state.at + 60_000 } });
  assert.equal(assigned.status, 'queued'); await delivery.next();
  assert.equal(row(assigned.reportId).state, 'queued');
  state.at += 1000;
  state.discovered = [scanned(repo, 'different-owner-session', state.at)];
  registry.recordHistory({ backend: 'codex', nativeSessionId: 'different-owner-session', cwd: repo, sourceRef: 'fixture:new-directory-scan' });
  await delivery.next();
  assert.equal(row(assigned.reportId).state, 'done'); assert.equal(state.turns.length, 2);
  assert.equal(await delivery.next(), false);
  const owned = registry.sessions({ taskRef: 'engineering:' + assigned.reportId }).filter(item => item.backend === 'codex');
  assert.equal(owned.length, 1); assert.equal(owned[0].nativeSessionId, 'owned-finite-session');
  assert.equal(owned[0].uses.length, 2); assert.ok(owned[0].uses.every(use => use.receipt?.outcome === 'completed'));
  assert.equal(new Set(owned[0].uses.map(use => use.operationId)).size, 2);
});

test('named deterministic QA stores sessions and evidence outside the repository without changing the artifact digest', async t => {
  const { repo, state, registry, delivery, input, row } = await fixture(t);
  const baseline = await engineeringArtifactDigest(repo);
  let deliveredDigest;
  state.run = async (workspace, { turn }) => {
    native(turn, 'engineer-for-qa');
    await writeFile(join(workspace, 'value.mjs'), 'export default 1;');
    deliveredDigest = await engineeringArtifactDigest(workspace);
    return { text: 'Ready for independent verification.', sessionId: 'engineer-for-qa' };
  };
  const assigned = await delivery.dispatch(input); assert.equal(assigned.status, 'queued'); await delivery.next();
  assert.equal(row(assigned.reportId).state, 'done');
  assert.equal(state.checks[0].before, baseline, 'saving the preflight check input must not add a repo file');
  assert.equal(await engineeringArtifactDigest(repo), deliveredDigest);
  assert.equal(row(assigned.reportId).artifact_digest, deliveredDigest);
  const check = await delivery.requestQA({ reportId: assigned.reportId, attempt: 1, expectedArtifactDigest: deliveredDigest, operationId: 'verify-same-artifact' });
  assert.equal(check.status, 'queued'); await delivery.next();
  assert.equal(state.turns.length, 1); assert.equal(await engineeringArtifactDigest(repo), deliveredDigest);
  assert.ok(state.checks.length >= 3);
  for (const checkCall of state.checks) {
    assert.equal(checkCall.before, checkCall.after);
    assert.equal(checkCall.context.employeeId, assigned.qaEmployeeId);
    assert.equal(checkCall.context.authorEmployeeId, assigned.leadEmployeeId);
    assert.notEqual(checkCall.context.employeeId, checkCall.context.authorEmployeeId);
    assert.equal(checkCall.context.sessionId, null); assert.equal(checkCall.context.permissions, 'verify_only');
  }
  const taskRef = 'engineering:' + assigned.reportId;
  const checks = registry.sessions({ taskRef }).filter(item => item.backend === 'tool');
  assert.equal(checks.length, state.checks.length);
  assert.ok(checks.every(item => item.employeeId === assigned.qaEmployeeId && item.nativeSessionId === null && !item.capabilities.resumable));
  for (const session of checks) {
    const evidence = registry.artifacts({ sessionRef: session.sessionRef });
    assert.ok(evidence.some(item => item.relativePath.endsWith('/input.json')));
    assert.ok(evidence.some(item => item.relativePath.endsWith('/output.json')));
    assert.ok(evidence.every(item => !inside(repo, item.path)), 'registry evidence must not silently alter the code under review');
    const saved = registry.readArtifact(session.uses[0].receipt.outputRef);
    assert.equal(saved.status, 'read'); assert.equal(typeof JSON.parse(saved.content).passed, 'boolean');
  }
  assert.deepEqual((await readdir(repo)).sort(), ['.git', 'value.mjs', 'value.test.mjs']);
  assert.equal(await readFile(join(repo, 'value.test.mjs'), 'utf8'), checkSource);
});

test('an unknown native engineering result retains its input and cannot be redispatched or replayed after restart', async t => {
  const { state, registry, delivery, input, row, reopen } = await fixture(t);
  state.run = async (_workspace, { turn }) => { native(turn, 'unknown-engineer-session'); return undefined; };
  const request = { ...input, check: undefined, goal: 'Prepare a bounded design without assuming completion' };
  const assigned = await delivery.dispatch(request); assert.equal(assigned.status, 'queued'); await delivery.next();
  const taskRef = 'engineering:' + assigned.reportId;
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

test('an author exit receipt cannot release an independent QA call that became unknown during restart', { timeout: 10_000 }, async t => {
  const { state, registry, delivery, input, row, restartServices } = await fixture(t);
  let entered, release, checks = 0;
  const waiting = new Promise(resolve => { entered = resolve; });
  const barrier = new Promise(resolve => { release = resolve; });
  state.check = async (...args) => {
    checks++;
    if (checks === 2) { entered(); await barrier; args[2]?.throwIfAborted(); }
    return runCheck(...args);
  };
  state.run = async (workspace, { turn }) => {
    native(turn, 'completed-author-before-qa');
    await writeFile(join(workspace, 'value.mjs'), 'export default 1;');
    return { text: 'Author has returned; independent QA has not.', sessionId: 'completed-author-before-qa' };
  };
  const assigned = await delivery.dispatch(input); assert.equal(assigned.status, 'queued');
  const stopOriginal = new AbortController();
  const original = delivery.next(stopOriginal.signal);
  await waiting;
  try {
    assert.equal(row(assigned.reportId).exit_confirmed, 1, 'the author process already returned before QA started');
    assert.equal(checks, 2); assert.equal(state.turns.length, 1);
    const taskRef = 'engineering:' + assigned.reportId;
    const inFlightQA = registry.sessions({ taskRef }).find(session => session.backend === 'tool' && session.state === 'busy');
    assert.ok(inFlightQA); assert.equal(inFlightQA.employeeId, assigned.qaEmployeeId);
    assert.equal(registry.recoverLaunching().recovered, 1);
    const recovered = restartServices();
    assert.equal(row(assigned.reportId).state, 'interrupted');
    assert.equal(recovered.registry.sessions({ taskRef }).find(session => session.sessionRef === inFlightQA.sessionRef).state, 'unknown');
    await recovered.delivery.next();
    assert.equal(checks, 2, 'author exit evidence must not permit a replacement check while the old QA result is unknown');
    assert.equal(state.turns.length, 1, 'recovery must not resend the author either');
    const retained = recovered.registry.sessions({ taskRef }).find(session => session.sessionRef === inFlightQA.sessionRef);
    assert.equal(retained.state, 'unknown'); assert.equal(retained.uses[0].state, 'unknown');
    assert.notEqual(row(assigned.reportId).state, 'done');
    assert.equal(await recovered.delivery.next(), false); assert.equal(checks, 2);
  } finally {
    // Simulate the old process disappearing only after all recovery assertions.
    stopOriginal.abort(new Error('fixture process terminated')); release(); await original;
  }
});

test('returned work resumes after a verified directory-only migration while retaining historical paths and rejecting unrelated version changes', async t => {
  const { root, repo, state, registry, delivery, input, row, command } = await fixture(t);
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
  const assigned = await delivery.dispatch({ ...input, requireOwnerReview: true });
  assert.equal(assigned.status, 'queued'); await delivery.next();
  assert.equal(row(assigned.reportId).state, 'returned'); assert.equal(row(assigned.reportId).exit_confirmed, 1);
  const oldCheckout = row(assigned.reportId).checkout;
  assert.equal(JSON.parse(oldCheckout).workspace, repo);
  const taskRef = 'engineering:' + assigned.reportId;
  const oldSession = registry.sessions({ taskRef }).find(session => session.backend === 'codex');
  const workspace = registry.projectDirectory('eng'), destination = join(root, 'moved-repo');
  const moved = registry.migrateProject({ projectId: 'eng', expectedVersion: workspace.version,
    operationId: 'move-returned-engineering', destination, mode: 'copy' });
  assert.equal(moved.status, 'ready', JSON.stringify(moved));
  assert.equal(moved.workspace.path, destination);
  assert.equal(row(assigned.reportId).checkout, oldCheckout, 'migration must not rewrite accepted historical evidence');
  assert.equal(registry.sessions({ taskRef }).find(session => session.sessionRef === oldSession.sessionRef).cwd, repo);
  assert.equal(delivery.resume({ reportId: assigned.reportId, attempt: 1, runtime: 'codex' }), true);
  assert.equal(state.storage.db.prepare('SELECT checkout FROM engineering_attempt_history WHERE report_id=? AND attempt=1').get(assigned.reportId).checkout,
    oldCheckout);
  await delivery.next();
  assert.equal(state.turns.length, 2); assert.equal(state.turns[1].workspace, destination); assert.equal(state.turns[1].turn.cwd, destination);
  assert.equal(row(assigned.reportId).state, 'review');
  assert.equal(await readFile(join(repo, 'value.mjs'), 'utf8'), 'export default 0;', 'copy migration retains the original artifacts');
  assert.equal(await readFile(join(destination, 'value.mjs'), 'utf8'), 'export default 1;');
  const successor = registry.sessions({ taskRef }).find(session => session.nativeSessionId === 'after-directory-migration');
  assert.ok(successor); assert.equal(successor.cwd, destination); assert.notEqual(successor.sessionRef, oldSession.sessionRef);
  assert.equal(successor.predecessorSessionRef, oldSession.sessionRef);
  assert.equal(delivery.review({ reportId: assigned.reportId, attempt: 2, accepted: false, note: 'One more bounded review correction.',
    expectedArtifactDigest: row(assigned.reportId).artifact_digest }), true);
  assert.equal(row(assigned.reportId).state, 'returned');
  command('RecordProjectDirective', { kind: 'continue', payload: { constraint: 'The project direction changed independently of directory migration.' } });
  assert.equal(delivery.resume({ reportId: assigned.reportId, attempt: 2, runtime: 'codex' }), false,
    'the migration receipt cannot authorize unrelated project version changes');
  assert.equal(state.turns.length, 2); assert.equal(row(assigned.reportId).attempt, 2);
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
  assert.equal(row(assigned.reportId).state, 'done'); assert.equal(state.turns.length, 1);
  assert.doesNotMatch(state.turns[0].prompt, /WITHDRAWN_DURING_ENGINEERING_QUOTA/);
  assert.match(state.turns[0].prompt, /CURRENT_ENGINEERING_NOTE/);
  const taskRef = 'engineering:' + assigned.reportId;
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
  assert.equal(row(assigned.reportId).state, 'done');
  const nativeSession = registry.sessions({taskRef:'engineering:'+assigned.reportId}).find(item=>item.backend==='codex');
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
  const assigned=await delivery.dispatch({...input,check:undefined,goal:'Save a failed attempt without replay'});
  assert.equal(assigned.status,'queued');
  await delivery.next();
  assert.equal(row(assigned.reportId).state,'blocked');
  const artifacts=registry.artifacts({taskRef:'engineering:'+assigned.reportId});
  const raw=artifacts.find(item=>item.relativePath.endsWith('/native-output.txt'));
  assert.ok(raw,'the invocation callback provides native stdout even if the provider fails');
  assert.ok(!raw.path.startsWith(repo+'/'),'the raw log must stay outside the repository');
  assert.match(registry.readArtifact(raw.id).content,/turn.completed/);
  assert.ok(registry.sessions({taskRef:'engineering:'+assigned.reportId}).some(item=>item.state==='unknown'));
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

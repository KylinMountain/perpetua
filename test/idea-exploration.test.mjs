import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from '../dist/core/storage.js';
import { Governance } from '../dist/core/governance.js';
import { EmployeeTeam } from '../dist/core/employee-team.js';
import { IdeaExploration, PrototypeNotStarted, runResearchAgent } from '../dist/business/lab/idea-exploration.js';
import { EngineeringDelivery } from '../dist/business/engineering/engineering-delivery.js';
import { engineeringPrototypeStatus } from '../dist/business/engineering/engineering-prototype-status.js';
import { DepartmentUnavailable } from '../dist/core/resource-budget.js';
import { localFixtureNode } from '../dist/core/local-placement.js';
import { WorkspaceRegistry } from '../dist/core/workspace-registry.js';
import { TicketIndex } from '../dist/core/tickets.js';
import { resolveLabEditorialReport } from '../dist/core/lab-report-handoff.js';
import { captureDatabase, historicalMigrations, rebuildHistoricalDatabase } from './helpers/historical-storage.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const report = {
  summary: 'A bounded search supports testing the smallest use case; market demand remains unknown.',
  facts: [{ claim: 'The supplied release supports export.', source: 'https://example.test/release' }],
  inferences: ['Export may reduce manual effort.'], unknowns: ['Whether users will keep using it.'],
  counterEvidence: ['The existing alternative already supports basic export.'],
  recommendation: { action: 'validate', reason: 'A technical capability is supported but demand is not.',
    nextStep: 'Run one bounded validation.', estimatedUnits: 2, stopCondition: 'Stop after the one use case.' },
};

async function fixture(t, extra = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'perpetua-ideas-'));
  const path = join(directory, 'employee.sqlite');
  const state = { at: Date.UTC(2026, 10, 2, 10), storage: await Storage.open(path), calls: [], quota: async () => {},
    agent: async () => JSON.stringify(report), ...extra };
  t.after(() => { state.storage.close(); return rm(directory, { recursive: true, force: true }); });
  const now = () => state.at;
  const open = () => {
    const g = new Governance(state.storage, { now }, state.node ?? localFixtureNode(4));
    const team = new EmployeeTeam(state.storage.db, 'owner', now); team.initializeDefaults();
    state.registry = state.workspaceRegistry ? new WorkspaceRegistry(state.storage.db, 'owner', { dataDirectory: join(directory, 'data'), now }) : undefined;
    const lab = new IdeaExploration(state.storage.db, g, { now, leaseMs: 10_000,
      agentFor: kind => ({ kind: state.forceKind ?? kind ?? 'codex', bin: 'fixture-' + (state.forceKind ?? kind ?? 'codex') }),
      dshTurnRunning: async id => state.dshRunning?.(id),
      ...(state.useProductionJournal ? {} : { observeDshTurn: async (...args) => state.observeDshTurn?.(...args) }), dshStop: async id => state.dshStop?.(id) ?? false,
      backgroundTurns: state.backgroundTurns,
      checkQuota: kind => state.quota(kind), prototype: state.prototype,
      workspaces: state.registry,
      runAgent: async (...args) => { state.calls.push({ kind: args[0].kind, prompt: args[1] }); return state.agent(...args); } });
    return { g, team, lab };
  };
  const opened = open();
  const send = (projectId, type, payload) => {
    const version = opened.g.status('owner').find(project => project.id === projectId)?.version;
    const result = opened.g.command('owner', { version: 1, commandId: randomUUID(), projectId, type, payload,
      ...(version ? { expectedVersion: version } : {}) });
    assert.equal(result.verdict, 'allow', result.reason); return result;
  };
  for (const [projectId, department] of [['lab', 'lab'], ['engineering', 'engineering']]) {
    const workspace = state.workspaceRegistry ? join(directory, projectId) : directory;
    await mkdir(workspace, { recursive: true });
    send(projectId, 'CreateProject', { title: projectId, workspace });
    send(projectId, 'ActivateCharter', { purpose: 'Bounded authorized ' + department + ' work', reportIntervalMs: 60_000 });
    if (!state.unbounded) send(projectId, 'SetBudget', { units: 30 });
    send(projectId, 'RecordProjectDirective', { kind: 'handover', payload: { department } });
  }
  if (!state.unbounded) assert.equal(opened.lab.configure('owner', { projectId: 'lab', weeklyUnits: 10, maxConcurrent: 2 }).status, 'configured');
  const start = (ideaId, changes = {}) => {
    if (!opened.lab.detail('owner', ideaId)) assert.equal(opened.lab.capture('owner', { ideaId, text: 'Explore ' + ideaId, messageId: ideaId }).status, 'captured');
    return opened.lab.start('owner', { requestId: 'start-' + ideaId, ideaId,
      expectedVersion: opened.lab.detail('owner', ideaId).version, projectId: 'lab', question: 'Can the export use case work?',
      criteria: 'Check one source, identify a counterexample, and state remaining uncertainty.',
      maxUnits: 4, maxAttempts: 4, deadline: state.at + 60_000, reviewAt: state.at + 30_000, ...changes });
  };
  const reopen = async (historicalVersion) => {
    const snapshot = historicalVersion === undefined ? null : captureDatabase(state.storage.db);
    state.storage.close();
    if (snapshot) (await rebuildHistoricalDatabase(path,historicalVersion,snapshot)).close();
    state.storage = await Storage.open(path);
    const result = open();
    result.g.recover();
    return result;
  };
  return { ...opened, state, directory, start, send, reopen };
}

test('capture preserves the original utterance and source, deduplicates delivery, and does no research', async t => {
  const { lab, state } = await fixture(t);
  const message = { messageId: 'one-message', text: '  Keep this idea.\n', originalText: 'Let me finish my current project;  Keep this idea.\n', source: 'secretary' };
  const first = lab.capture('owner', message), second = lab.capture('owner', message);
  assert.equal(second.ideaId, first.ideaId); assert.equal(second.replayed, true);
  assert.equal(lab.capture('owner', { ...message, text: 'A different idea' }).reason, 'idea_source_payload_conflict');
  assert.equal(lab.detail('owner', first.ideaId).text, message.text);
  assert.equal(lab.detail('owner', first.ideaId).source.originalText, message.originalText);
  assert.equal(lab.detail('owner', first.ideaId).state, 'captured');
  assert.equal(lab.list('someone-else').length, 0);
  assert.equal(await lab.tick(), false); assert.equal(state.calls.length, 0);
  assert.equal(state.storage.db.prepare('SELECT count(*) AS n FROM idea_explorations').get().n, 0);
});

test('closing an expired exploration archives it without manufacturing a result or another attempt', async t => {
  const {lab,g,state,start,reopen}=await fixture(t);
  const receipt=start('expired-close'); assert.equal(receipt.status,'accepted');
  const active=lab.detail('owner','expired-close');
  const close={decisionId:'archive-expired',ideaId:active.id,expectedVersion:active.version,action:'close',reason:'No more work needed'};
  assert.equal(lab.decide('owner',close).reason,'idea_not_closable');
  state.at += 120_000;
  await lab.tick();
  const expired=lab.detail('owner',active.id), run=expired.explorations[0], db=state.storage.db;
  assert.equal(expired.phase,'stopped'); assert.equal(run.stop_reason,'deadline');
  assert.ok(db.prepare('SELECT 1 FROM open_commitments WHERE id=?').get(run.commitment_id));
  assert.deepEqual(expired.reports,[]);
  const requested={...close,expectedVersion:expired.version};
  const result=lab.decide('owner',requested);
  assert.equal(result.status,'decided');
  assert.deepEqual(lab.decide('owner',requested),result,'one decision even when the answer was lost');
  assert.equal(lab.decide('owner',{...requested,decisionId:'old-view-again'}).reason,'idea_version_conflict');
  assert.equal(db.prepare('SELECT 1 FROM open_commitments WHERE id=?').get(run.commitment_id),undefined);
  assert.equal(g.departmentReports('owner',0).filter(item=>item.causationId===run.id && item.state!=='superseded').length,0);
  const restored=(await reopen()).lab.detail('owner',active.id);
  assert.equal(restored.phase,'closed');
  assert.equal(restored.status,'done'); assert.equal(restored.statusNote,'已结题');
  assert.equal(restored.explorations[0].stop_reason,'deadline');
  assert.deepEqual(restored.reports,[]);
  assert.equal(restored.explorations[0].attempts.length,run.attempts.length);
  assert.equal(state.calls.length,0);
});

test('closing an expired exploration keeps its unknown execution and reservation fenced', async t => {
  const {lab,state,start}=await fixture(t,{workspaceRegistry:true,forceKind:'dsh',
    agent:async (agent,_prompt,_signal,_record,turn)=>{
      researchNativeReceipt(agent,turn,'session-aaaa9999-2222-4333-8444-555566667778');
      turn.onDshTurn({afterSeq:3,promptDigest:digest('unknown close')});
      return undefined;
    }});
  assert.equal(start('unknown-close').status,'accepted');
  await lab.tick();
  state.at+=120_000; await lab.tick();
  const before=lab.detail('owner','unknown-close'), attempt=before.explorations[0].attempts[0];
  const reservation=()=>state.storage.db.prepare('SELECT state,used FROM reservations WHERE dispatch_id=?').get(attempt.dispatch_id);
  assert.equal(attempt.state,'unknown');
  const held=reservation(); assert.ok(['held','pending_reconciliation'].includes(held.state));
  assert.equal(lab.decide('owner',{decisionId:'archive-unknown',ideaId:before.id,expectedVersion:before.version,action:'close',reason:'No further research'}).status,'decided');
  const closed=lab.detail('owner',before.id);
  assert.equal(closed.phase,'closed'); assert.equal(closed.explorations[0].attempts[0].state,'unknown');
  assert.deepEqual(reservation(),held);
  assert.deepEqual(closed.reports,[]);
});

test('closing with a conclusion keeps the exact report in history and cannot skip its version check', async t => {
  const {lab,start,state}=await fixture(t);
  assert.equal(start('concluded-close').status,'accepted');
  await lab.tick();
  const before=lab.detail('owner','concluded-close');
  assert.equal(before.phase,'conclusion'); assert.ok(before.latestReportDigest);
  const close={decisionId:'archive-concluded',ideaId:before.id,expectedVersion:before.version,action:'close',reason:'Keep this conclusion'};
  assert.equal(lab.decide('owner',close).reason,'idea_report_version_conflict');
  assert.equal(lab.decide('owner',{...close,reportDigest:'0'.repeat(64)}).reason,'idea_report_version_conflict');
  assert.equal(lab.decide('owner',{...close,reportDigest:before.latestReportDigest}).status,'decided');
  const after=lab.detail('owner',before.id);
  assert.equal(after.phase,'closed'); assert.equal(after.latestReportId,before.latestReportId);
  assert.deepEqual(after.reports,before.reports);
  assert.equal(after.convertedProjectId,null);
  assert.equal(state.calls.length,1);
});

test('research uses named employees and core reservations; its conclusion goes straight to In Review and converts once', async t => {
  const { lab, g, state, start, team, reopen } = await fixture(t);
  const receipt = start('export'); assert.equal(receipt.status, 'accepted');
  // The research is a ticket of its project; the idea page shows its key.
  assert.equal(new TicketIndex(state.storage.db, 'owner').indexDepartmentRecords(), 0, 'ticket already exists when accepted');
  const initial = lab.detail('owner', 'export');
  const run = initial.explorations[0];
  assert.match(run.ticket_key, /^[A-Z]{2,5}-00001$/);
  assert.equal(receipt.ticketKey, run.ticket_key);
  assert.equal(team.employee(run.employee_id).role, 'researcher');
  assert.equal(run.reviewer_id, null, 'nobody else is assigned to review the conclusion');
  const work = state.storage.db.prepare('SELECT * FROM work_requests WHERE id=?').get(run.work_request_id);
  assert.equal(work.lead_employee_id, run.employee_id); assert.equal(work.commitment_id, run.commitment_id);
  assert.equal(g.claimExecution(), undefined, 'the fixture adapter never claims research work');
  assert.equal(await lab.tick(), true);
  assert.equal(lab.detail('owner', 'export').reports.length, 1);
  assert.equal(g.nextVerification(), undefined, 'the generic verifier never self-accepts a research report');
  const recovered = await reopen();
  assert.equal(await recovered.lab.tick(), false, 'nothing is left to run after restart');
  const ready = recovered.lab.detail('owner', 'export');
  assert.deepEqual([ready.phase, ready.status, ready.statusLabel, ready.statusNote], ['conclusion', 'in_review', 'In Review', '研究有结论，等你定']);
  assert.equal(state.calls.length, 1, 'no independent review is run');
  assert.equal(typeof recovered.lab.review, 'undefined');
  assert.equal(ready.explorations[0].budget.committedUnits, 1);
  assert.equal(recovered.lab.policies('owner')[0].usedThisWeek, 1);
  assert.equal(state.storage.db.prepare('SELECT count(*) AS n FROM open_commitments WHERE id=?').get(run.commitment_id).n, 0);
  const decide = { decisionId: 'convert-export', ideaId: 'export', expectedVersion: ready.version, action: 'convert', reason: 'Proceed with the existing engineering project.',
    reportDigest: ready.latestReportDigest, target: { projectId: 'engineering' } };
  assert.equal(recovered.lab.decide('owner', { ...decide, reportDigest: 'b'.repeat(64) }).reason, 'idea_report_version_conflict');
  const converted = recovered.lab.decide('owner', decide); assert.equal(converted.state, 'converted');
  assert.deepEqual(recovered.lab.decide('owner', decide), converted); assert.equal(await recovered.lab.tick(), false);
  assert.equal(state.calls.length, 1);
});

test('conversion needs the shown report and an existing target; nothing is reviewed on the way', async t => {
  const { lab, state, start } = await fixture(t);
  start('owner-review'); await lab.tick();
  const ready = lab.detail('owner', 'owner-review');
  const decision = { decisionId: 'owner-yes', ideaId: ready.id, expectedVersion: ready.version,
    action: 'convert', reason: 'I accept this report and assign the work.', reportDigest: ready.latestReportDigest, target: { projectId: 'missing' } };
  assert.equal(lab.decide('owner', decision).reason, 'idea_conversion_target_unavailable');
  assert.equal(lab.detail('owner', 'owner-review').status, 'in_review', 'an invalid target leaves the conclusion waiting for him');
  const converted = lab.decide('owner', { ...decision, target: { projectId: 'engineering' } });
  assert.equal(converted.state, 'converted');
  assert.deepEqual([lab.detail('owner', 'owner-review').status, lab.detail('owner', 'owner-review').statusNote], ['done', '转成项目']);
  assert.equal(state.storage.db.prepare('SELECT count(*) AS n FROM idea_report_reviews').get().n, 0);
  assert.equal(state.calls.length, 1, 'no redundant model or Owner confirmation is introduced');
});

test('without a lab budget or project budget, research runs with a two-week window and twenty calls', async t => {
  const { lab, state } = await fixture(t, { unbounded: true });
  assert.equal(lab.capture('owner', { ideaId: 'open', text: 'Explore open', messageId: 'open' }).status, 'captured');
  const started = lab.start('owner', { requestId: 'start-open', ideaId: 'open', expectedVersion: lab.detail('owner', 'open').version,
    projectId: 'lab', question: 'How to deploy it here?', criteria: 'A runnable plan with measured speed.' });
  assert.equal(started.status, 'accepted', started.reason);
  const run = lab.detail('owner', 'open').explorations[0];
  assert.deepEqual([run.max_units, run.deadline - state.at, run.review_at - state.at], [20, 14 * 86_400_000, 14 * 86_400_000]);
  await lab.tick();
  assert.equal(state.calls.length, 1, 'no lab or project budget holds it back');
  assert.equal(lab.detail('owner', 'open').status, 'in_review');
});

test('research cannot escape project authority, named role, capacity, or weekly budget', async t => {
  const { lab, state, start, team, g } = await fixture(t);
  assert.equal(start('foreign', { projectId: 'engineering' }).reason, 'authorized_lab_project_required');
  const engineer = team.resolveRecipient({ role: 'engineer' }).employeeId;
  assert.equal(start('wrong-role', { employeeId: engineer }).status, 'denied');
  assert.equal(start('too-small', { mode: 'prototype', maxUnits: 2, prototype: { projectId: 'engineering', goal: 'Build it.', maxUnits: 2 } }).reason,
    'exploration_budget_cannot_cover_delivery');
  lab.configure('owner', { projectId: 'lab', weeklyUnits: 1, maxConcurrent: 1, expectedVersion: 1 });
  assert.equal(start('first').status, 'accepted'); await lab.tick();
  assert.equal(lab.detail('owner', 'first').status, 'in_review');
  assert.equal(start('bounded').status, 'accepted'); await lab.tick();
  assert.equal(await lab.tick(), false); assert.equal(state.calls.length, 1);
  const waiting = lab.detail('owner', 'bounded');
  assert.equal(waiting.waitReason, 'lab_weekly_budget');
  assert.deepEqual([waiting.statusLabel, waiting.statusNote], ['Blocked', '等本周实验室额度']);
  state.at += 7 * 86_400_000;
  assert.equal(await lab.tick(), true); assert.equal(state.calls.length, 1, 'an expired scope never gains new weekly authority');
  assert.equal(lab.detail('owner', 'bounded').explorations[0].stop_reason, 'deadline');
  assert.ok(g.departmentReports('owner', 0).some(item => item.state !== 'superseded' && item.kind === 'blocked' && item.summary.includes('deadline')),
    'a terminal stop has a current receipt for the secretary instead of hiding every report');
});

test('temporary prelaunch quota failure releases resources and retries the same operation', async t => {
  const { lab, state, start } = await fixture(t);
  start('quota'); let unavailable = true;
  state.quota = async () => { if (unavailable) throw new DepartmentUnavailable('provider_quota', state.at + 1000); };
  await lab.tick(); const waiting = lab.detail('owner', 'quota');
  assert.equal(state.calls.length, 0); assert.equal(waiting.waitReason, 'provider_quota');
  assert.equal(waiting.explorations[0].budget.committedUnits, 0);
  const operation = waiting.explorations[0].attempts[0].operation_id;
  unavailable = false; state.at += 1001; await lab.tick();
  assert.equal(state.calls.length, 1);
  assert.equal(lab.detail('owner', 'quota').explorations[0].attempts[0].operation_id, operation);
});

test('parking cancels only the matching idea; condition evidence resumes the remaining scope exactly once', async t => {
  const { lab, state, start } = await fixture(t);
  start('parked'); start('unrelated');
  const before = lab.detail('owner', 'parked');
  const parked = lab.decide('owner', { decisionId: 'park-one', ideaId: before.id, expectedVersion: before.version,
    action: 'park', reason: 'Wait for the release.', condition: 'export released' });
  assert.equal(parked.state, 'parked');
  assert.ok(new EmployeeTeam(state.storage.db, 'owner').pendingWork(before.explorations[0].employee_id).some(work => work.kind === 'exploration'),
    'a parked unfulfilled commitment still requires handoff before retirement');
  assert.equal(lab.detail('owner', 'parked').explorations[0].attempts[0].state, 'cancelled');
  await lab.tick(); await lab.tick(); assert.equal(state.calls.length, 1, 'the unrelated idea continues');
  assert.equal(lab.detail('owner', 'unrelated').status, 'in_review');
  assert.equal(await lab.tick(), false);
  lab.observe('owner', { ideaId: 'parked', eventId: 'unrelated-news', evidenceDigest: digest('news'), summary: 'Different release news.' });
  assert.equal(await lab.tick(), false, 'a different condition does not authorize research');
  const observation = { ideaId: 'parked', eventId: 'release', evidenceDigest: digest('released'), summary: 'Source confirms export released.', satisfiedCondition: 'export released' };
  assert.equal(lab.observe('owner', observation).changed, true);
  assert.equal(lab.observe('owner', observation).changed, false);
  await lab.tick(); await lab.tick(); assert.equal(state.calls.length, 2);
  assert.equal(lab.detail('owner', 'parked').status, 'in_review');
  assert.equal(await lab.tick(), false); assert.equal(state.calls.length, 2);
  assert.equal(lab.decide('owner', { decisionId: 'stale-park', ideaId: 'parked', expectedVersion: before.version, action: 'discard', reason: 'Old answer' }).reason, 'idea_version_conflict');
});

test('parked active work retains unknown occupancy and a late result never advances or blocks another idea', async t => {
  const { lab, state, start } = await fixture(t);
  let release, entered;
  const running = new Promise(resolve => { entered = resolve; });
  state.agent = async () => { entered(); return new Promise(resolve => { release = resolve; }); };
  start('inflight'); const pending = lab.tick(); await running;
  const before = lab.detail('owner', 'inflight');
  lab.decide('owner', { decisionId: 'park-inflight', ideaId: before.id, expectedVersion: before.version, action: 'park', reason: 'Pause now.' });
  assert.equal(lab.detail('owner', 'inflight').explorations[0].budget.committedUnits, 1);
  release(JSON.stringify(report)); await pending;
  const stopped = lab.detail('owner', 'inflight');
  assert.equal(stopped.state, 'parked'); assert.equal(stopped.reports.length, 0);
  assert.equal(stopped.explorations[0].attempts[0].state, 'cancelled');
  assert.equal(stopped.explorations[0].budget.committedUnits, 1, 'late known usage remains counted');
  state.agent = async () => JSON.stringify(report);
  start('after-stop'); await lab.tick();
  assert.equal(lab.detail('owner', 'after-stop').status, 'in_review');
});

test('an unknown execution survives restart without replay and resumes only after stopped-process evidence', async t => {
  const { lab, state, start, reopen } = await fixture(t);
  state.agent = async () => undefined;
  start('unknown', { maxAttempts: 4 }); await lab.tick();
  const unknown = lab.detail('owner', 'unknown'), attempt = unknown.explorations[0].attempts[0];
  assert.equal(attempt.state, 'unknown'); assert.equal(unknown.explorations[0].budget.committedUnits, 1);
  const recovered = await reopen();
  assert.equal(await recovered.lab.tick(), false); assert.equal(state.calls.length, 1);
  const reconciliation = { ideaId: 'unknown', attemptId: attempt.id, evidenceDigest: digest('process stopped'), processStopped: true, usedUnits: 1 };
  assert.equal(recovered.lab.reconcile('owner', reconciliation).status, 'reconciled');
  assert.equal(recovered.lab.reconcile('owner', reconciliation).replayed, true);
  state.agent = async () => JSON.stringify(report);
  await recovered.lab.tick(); await recovered.lab.tick();
  assert.equal(state.calls.length, 2); assert.equal(recovered.lab.detail('owner', 'unknown').status, 'in_review');
  assert.equal(recovered.lab.detail('owner', 'unknown').explorations[0].budget.committedUnits, 2);
});

test('discard terminates only its commitments; a later explicit restart cannot revive old receipts', async t => {
  const { lab, state, start } = await fixture(t);
  start('discard'); const ready = lab.detail('owner', 'discard');
  const old = ready.explorations[0];
  lab.decide('owner', { decisionId: 'discard-now', ideaId: ready.id, expectedVersion: ready.version, action: 'discard', reason: 'Stop this direction.' });
  assert.equal(state.storage.db.prepare('SELECT disposition FROM commitment_dispositions WHERE commitment_id=?').get(old.commitment_id).disposition, 'cancelled');
  assert.ok(state.storage.db.prepare('SELECT cancelled_at FROM work_requests WHERE id=?').get(old.work_request_id).cancelled_at);
  const discarded = lab.detail('owner', 'discard');
  lab.decide('owner', { decisionId: 'restart-direction', ideaId: ready.id, expectedVersion: discarded.version, action: 'resume', reason: 'Use a newly bounded question.' });
  assert.equal(start('discard', { requestId: 'replacement', expectedVersion: lab.detail('owner', 'discard').version }).status, 'accepted');
  await lab.tick(); await lab.tick();
  assert.equal(lab.detail('owner', 'discard').reports.length, 1);
  assert.equal(state.calls.length, 1, 'the discarded scope never ran');
  assert.equal(lab.decide('owner', { decisionId: 'late', ideaId: ready.id, expectedVersion: ready.version, action: 'park',
    reason: 'Late answer' }).reason, 'idea_version_conflict');
});

test('expired parked ideas can be reauthorized without reviving expired budgets or commitments', async t => {
  const { lab, state, start } = await fixture(t);
  start('expired'); const before = lab.detail('owner', 'expired');
  lab.decide('owner', { decisionId: 'park-expired', ideaId: before.id, expectedVersion: before.version, action: 'park', reason: 'Wait.' });
  state.at += 61_000;
  lab.observe('owner', { ideaId: before.id, eventId: 'new-context', evidenceDigest: digest('new context'), summary: 'New facts worth investigating.' });
  const parked = lab.detail('owner', before.id);
  assert.equal(lab.decide('owner', { decisionId: 'resume-expired', ideaId: before.id, expectedVersion: parked.version, action: 'resume', reason: 'Reconsider with a new scope.' }).state, 'triaged');
  assert.equal(await lab.tick(), false);
  assert.equal(start('expired', { requestId: 'fresh-window' }).status, 'accepted');
  const runs = lab.detail('owner', before.id).explorations;
  assert.equal(runs.length, 2); assert.notEqual(runs[0].commitment_id, runs[1].commitment_id);
  assert.ok(runs[0].stopped_at);
});

test('an unreadable research result is retried within its bounds; the delivered conclusion is immutable', async t => {
  const { lab, state, start } = await fixture(t);
  let calls = 0;
  state.agent = async () => ++calls === 1 ? 'not a report' : JSON.stringify(report);
  start('revise', { maxUnits: 4, maxAttempts: 4 });
  for (let i = 0; i < 3; i++) await lab.tick();
  const ready = lab.detail('owner', 'revise');
  assert.equal(ready.reports.length, 1); assert.equal(ready.status, 'in_review');
  assert.equal(ready.explorations[0].budget.committedUnits, 2); assert.equal(state.calls.length, 2);
  assert.equal(await lab.tick(), false);
  assert.throws(() => state.storage.db.prepare('UPDATE idea_reports SET body=? WHERE id=?').run('{}', ready.reports[0].id), /immutable/);
});

test('a minimal prototype uses one durable engineering operation and shares the exploration budget', async t => {
  const submitted = [], stopped = []; let status = { state: 'running' };
  const prototype = { submit: async request => { submitted.push(request); return { reportId: 'engineering-prototype' }; },
    inspect: () => status, stop: (...args) => { stopped.push(args); } };
  const { lab, state, start, g } = await fixture(t, { prototype, workspaceRegistry: true });
  start('prototype', { mode: 'prototype', maxUnits: 4, maxAttempts: 3,
    prototype: { projectId: 'engineering', goal: 'Export one document.', maxUnits: 2 } });
  assert.equal(g.claimExecution(), undefined);
  await lab.tick(); assert.equal(submitted.length,1);
  assert.equal(await lab.tick(),true,'the first confirmed child activity publishes a status change');
  assert.equal(lab.detail('owner','prototype').status,'in_progress');
  assert.equal(await lab.tick(),false,'the same child observation is not another status change');
  const waiting = lab.detail('owner', 'prototype').explorations[0];
  assert.equal(waiting.budget.committedUnits, 2);
  assert.equal(waiting.attempts[0].execution.operationId, submitted[0].operationId);
  assert.equal(state.storage.db.prepare('SELECT count(*) AS n FROM local_placements WHERE dispatch_id=?')
    .get(waiting.attempts[0].dispatch_id).n, 0, 'parent handoff consumes budget, never the child execution slot');
  status = { state: 'completed', evidence: { displayedStatus: 'done' }, usedUnits: 2, processStopped: false };
  await lab.tick();
  assert.equal(lab.detail('owner','prototype').explorations[0].attempts[0].execution.state,'unknown','a completed label does not prove exit');
  assert.equal(state.calls.length,0,'an unconfirmed child cannot start research');
  status = { state: 'completed', evidence: { detail: 'tested prototype', frozenDigest: digest('tested prototype') }, usedUnits: 2, processStopped: true };
  await lab.tick(); await lab.tick(); await lab.tick();
  assert.equal(submitted.length, 1); assert.equal(state.calls.length, 1); assert.equal(stopped.length, 0);
  const ready = lab.detail('owner', 'prototype');
  assert.equal(ready.explorations[0].budget.committedUnits, 3); assert.equal(ready.status, 'in_review');
  assert.match(state.calls[0].prompt, /tested prototype|frozenDigest/);
  const privatePrototype = ready.materials.find(item => item.relativePath.endsWith('/prototype-input.json'));
  assert.ok(privatePrototype);
  assert.ok(privatePrototype.path.startsWith(join(state.registry.dataDirectory, 'workspace-evidence', 'lab') + '/'),
    'the original Owner idea and authorized prototype scope must remain outside the project root');
  assert.ok(ready.materials.some(item => item.relativePath.endsWith('/prototype-reference.json')));
  const result = ready.materials.find(item => item.relativePath.includes('/prototype-receipts/')
    && state.registry.readArtifact(item.id).content.includes('"completed"'));
  assert.ok(result); assert.match(state.registry.readArtifact(result.id).content, /engineering-prototype/);
});

test('prototype status after restart tracks the already submitted engineering job', async t => {
  let status = { state: 'running' };
  let submissions = 0;
  const prototype = { submit: async () => { submissions++; return { reportId: 'original-prototype' }; },
    inspect: () => status, stop: () => {} };
  const { lab, start, reopen } = await fixture(t, { prototype });
  start('restart-prototype', { mode: 'prototype', maxUnits: 4, maxAttempts: 3,
    prototype: { projectId: 'engineering', goal: 'One bounded prototype.', maxUnits: 2 } });
  await lab.tick();
  const restarted = await reopen();
  const view = () => restarted.lab.detail('owner', 'restart-prototype');
  assert.equal(view().attemptState, 'unknown');
  assert.equal(await restarted.lab.tick(), true);
  assert.deepEqual([view().status, view().statusNote], ['in_progress', '做原型']);
  status = { state: 'queued' };
  await restarted.lab.tick();
  assert.equal(view().status, 'todo');
  status = { state: 'unknown' };
  await restarted.lab.tick();
  assert.equal(view().status, 'blocked');
  status = { state: 'completed', usedUnits: 1, evidence: { checked: true }, processStopped: true };
  await restarted.lab.tick();
  await restarted.lab.tick();
  assert.equal(submissions, 1);
  assert.equal(view().status, 'in_review');
});

test('parked prototypes are stopped, keep uncertain usage reserved, and retain later evidence without advancement', async t => {
  const stopped = []; let status = { state: 'running' };
  const prototype = { submit: async () => ({ reportId: 'parked-prototype' }), inspect: () => status,
    stop: (...args) => { stopped.push(args); } };
  const { lab, state, start } = await fixture(t, { prototype });
  start('stop-prototype', { mode: 'prototype', maxUnits: 4, maxAttempts: 3,
    prototype: { projectId: 'engineering', goal: 'One bounded prototype.', maxUnits: 2 } });
  await lab.tick(); const running = lab.detail('owner', 'stop-prototype');
  lab.decide('owner', { ideaId: running.id, decisionId: 'park-prototype', expectedVersion: running.version, action: 'park', reason: 'Hold this idea.' });
  status = { state: 'unknown', reason: 'The engineering process has not acknowledged stop.' };
  await lab.tick(); assert.equal(stopped.length, 1); assert.equal(state.calls.length, 0);
  assert.equal(lab.detail('owner', running.id).explorations[0].budget.committedUnits, 2);
  assert.equal(await lab.tick(), false, 'repeated unknown observations never resubmit or spin the daemon');
  status = { state: 'completed', evidence: { passed: true }, usedUnits: 1, processStopped: true };
  await lab.tick(); const closed = lab.detail('owner', running.id);
  assert.equal(closed.state, 'parked'); assert.equal(closed.reports.length, 0); assert.equal(state.calls.length, 0);
  assert.equal(closed.explorations[0].attempts[0].state, 'cancelled');
  assert.equal(closed.explorations[0].budget.committedUnits, 1);
});

test('parking while prototype submission is pending aborts the submit and stops a late child receipt immediately', async t => {
  const stops = []; let entered, resolveSubmit, submitted, status = { state: 'queued' };
  const submitting = new Promise(resolve => { entered = resolve; });
  const prototype = { submit: async request => { submitted = request; entered(); return new Promise(resolve => { resolveSubmit = resolve; }); },
    find: () => undefined, inspect: () => status, stop: (...args) => { stops.push(args); } };
  const { lab, state, start } = await fixture(t, { prototype });
  start('submit-race', { mode: 'prototype', maxUnits: 4, maxAttempts: 3,
    prototype: { projectId: 'engineering', goal: 'One bounded prototype.', maxUnits: 2 } });
  const pending = lab.tick(); await submitting;
  const running = lab.detail('owner', 'submit-race');
  lab.decide('owner', { ideaId: running.id, decisionId: 'park-before-link', expectedVersion: running.version, action: 'park', reason: 'Stop this idea now.' });
  assert.equal(submitted.signal.aborted, true, 'the persisted stop reaches an in-progress bridge submit without waiting for another tick');
  resolveSubmit({ reportId: 'late-child' }); await pending;
  const linked = lab.detail('owner', running.id);
  assert.equal(linked.explorations[0].attempts[0].external_ref, 'late-child');
  assert.ok(stops.some(([, id]) => id === 'late-child'), 'a child created during the race is immediately stopped and stays auditable');
  assert.equal(linked.explorations[0].budget.committedUnits, 2, 'stop requested alone does not release uncertain resources');
  status = { state: 'cancelled', processStopped: true, usedUnits: 0 }; await lab.tick();
  const stopped = lab.detail('owner', running.id);
  assert.equal(stopped.state, 'parked'); assert.equal(stopped.explorations[0].budget.committedUnits, 0);
  assert.equal(stopped.reports.length, 0); assert.equal(state.calls.length, 0);
});

test('a durable child receipt lost before local linkage is recovered by operation and never submitted again', async t => {
  const receipts = new Map(), stops = []; let calls = 0, status = { state: 'unknown', reason: 'The child has not confirmed exit.' };
  const prototype = { submit: async request => { calls++; receipts.set(request.operationId, { reportId: 'persisted-child' });
    throw new Error('Crash after engineering dispatch committed, before its response was linked.'); },
    find: (_owner, operationId) => receipts.get(operationId), inspect: () => status, stop: (...args) => { stops.push(args); } };
  const { lab, state, start, reopen } = await fixture(t, { prototype });
  start('lost-receipt', { mode: 'prototype', maxUnits: 4, maxAttempts: 3,
    prototype: { projectId: 'engineering', goal: 'One bounded prototype.', maxUnits: 2 } });
  await lab.tick(); const lost = lab.detail('owner', 'lost-receipt');
  assert.equal(lost.explorations[0].attempts[0].external_ref, null); assert.equal(lost.explorations[0].attempts[0].state, 'unknown');
  lab.decide('owner', { ideaId: lost.id, decisionId: 'discard-lost', expectedVersion: lost.version, action: 'discard', reason: 'Stop this direction.' });
  const recovered = await reopen();
  assert.equal(await recovered.lab.tick(), true, 'recovery finds the external child by the durable operation ID');
  const linked = recovered.lab.detail('owner', lost.id);
  assert.equal(linked.explorations[0].attempts[0].external_ref, 'persisted-child'); assert.equal(calls, 1);
  assert.ok(stops.some(([, id]) => id === 'persisted-child'));
  assert.equal(linked.explorations[0].budget.committedUnits, 2);
  assert.equal(await recovered.lab.tick(), false); assert.equal(calls, 1);
  status = { state: 'cancelled', processStopped: false, usedUnits: 1 };
  assert.equal(await recovered.lab.tick(), false, 'a cancelled label is not a worker exit receipt');
  assert.equal(recovered.lab.detail('owner', lost.id).explorations[0].budget.committedUnits, 2);
  status = { state: 'cancelled', processStopped: true, usedUnits: 1 }; await recovered.lab.tick();
  const stopped = recovered.lab.detail('owner', lost.id);
  assert.equal(stopped.state, 'discarded'); assert.equal(stopped.explorations[0].budget.committedUnits, 1);
  assert.equal(stopped.reports.length, 0); assert.equal(state.calls.length, 0); assert.equal(calls, 1);
});

test('a definite engineering rejection releases unused exploration credit instead of inventing an unknown process', async t => {
  const prototype = { submit: async () => { throw new PrototypeNotStarted('project_not_active'); },
    inspect: () => { throw new Error('No child operation exists.'); }, stop: () => {} };
  const { lab, state, start } = await fixture(t, { prototype });
  start('not-started', { mode: 'prototype', maxUnits: 4, maxAttempts: 3,
    prototype: { projectId: 'engineering', goal: 'One bounded prototype.', maxUnits: 2 } });
  await lab.tick(); const closed = lab.detail('owner', 'not-started');
  assert.equal(closed.explorations[0].budget.committedUnits, 0); assert.equal(closed.waitReason, 'project_not_active');
  assert.equal(closed.explorations[0].attempts[0].state, 'failed'); assert.equal(state.calls.length, 0);
});

test('the atomic charter path verifies the frozen report and consumes the same explicit Owner approval', async t => {
  const { lab, state, start, g } = await fixture(t);
  const started=start('formal'); await lab.tick(); const ready = lab.detail('owner', 'formal');
  const command = { version: 1, projectId: ready.proposedProjectId, type: 'ConfirmCharter', commandId: 'formal-charter', payload: {
    ideaId: ready.id, ideaVersion: ready.version, reportDigest: ready.latestReportDigest,
    project: { title: 'Formal export project', workspace: '/approved/workspace' },
    charter: { purpose: 'Implement one export flow.', reportIntervalMs: 60_000 },
    goal: { goalId: 'first-export', title: 'Export', baseline: 'None', target: 'One verified flow', criteria: { kind: 'fixtureValue', expected: 'verified' }, reviewIntervalMs: 60_000 },
    commitment: { id: 'first-flow', deliverable: 'One verified export', dueAt: state.at + 60_000 }, units: 3,
  } };
  const stale = g.command('owner', { ...command, commandId: 'stale-charter', payload: { ...command.payload, reportDigest: '0'.repeat(64) } });
  assert.equal(stale.reason, 'idea_report_version_conflict'); assert.equal(g.status('owner').length, 2);
  assert.equal(g.command('owner', command).verdict, 'allow');
  assert.equal(lab.detail('owner', ready.id).state, 'converted');
  assert.equal(lab.detail('owner', ready.id).statusLabel, 'Done');
  assert.equal(resolveLabEditorialReport(state.storage.db,'owner',started.ticketKey)?.reportId,ready.reports[0].id,
    'a charted project can cite its original accepted Lab report');
  assert.equal(state.storage.db.prepare('SELECT count(*) AS n FROM idea_report_reviews').get().n, 0);
  assert.equal(state.calls.length, 1);
});

test('external commitment cancellation and required project grants cannot be bypassed by the lab policy', async t => {
  const { lab, state, start, send } = await fixture(t, { node: localFixtureNode(4, undefined, 'owner', false, true) });
  // An unreadable first answer leaves the commitment open with a retry queued.
  state.agent = async () => 'not a report';
  start('node-scope'); assert.equal(await lab.tick(), false); assert.equal(state.calls.length, 0);
  assert.equal(lab.detail('owner', 'node-scope').waitReason, 'local_node_grant_unavailable');
  send('lab', 'GrantLocalNode', { maxSlots: 1, expiresAt: state.at + 60_000 }); await lab.tick();
  const ready = lab.detail('owner', 'node-scope'); assert.equal(state.calls.length, 1);
  send('lab', 'DecideCommitment', { commitmentId: ready.explorations[0].commitment_id, disposition: 'cancelled', reason: 'Cancel this commitment.' });
  await lab.tick(); assert.equal(state.calls.length, 1); assert.equal(lab.detail('owner', ready.id).explorations[0].stop_reason, 'authorization_changed');
});

test('a retry and a post-quota launch load current project memories instead of the old employee snapshot', async t => {
  const { lab, state, start, team } = await fixture(t, { workspaceRegistry: true });
  const researcher = team.resolveRecipient({ role: 'researcher' }).employeeId;
  for (const [memoryId, projectId, text, validUntil] of [
    ['withdraw-before-launch', 'lab', 'WITHDRAWN_PRIVATE_NOTE', state.at + 60_000],
    ['expires-before-retry', 'lab', 'EXPIRING_RESEARCH_NOTE', state.at + 1000],
    ['foreign-project', 'engineering', 'ENGINEERING_ONLY_NOTE', state.at + 60_000],
  ]) assert.equal(team.memories.record({ employeeId: researcher, memoryId, projectId, text, sourceRef: memoryId,
    sourceDigest: digest(memoryId), validUntil }).status, 'recorded');
  state.quota = async () => { team.memories.withdraw({ employeeId: researcher, memoryId: 'withdraw-before-launch' }); };
  let answers = 0;
  state.agent = async () => ++answers === 1 ? 'not a report' : JSON.stringify(report);
  start('memory', { maxUnits: 4, maxAttempts: 4 }); await lab.tick();
  assert.match(state.calls[0].prompt, /EXPIRING_RESEARCH_NOTE/);
  assert.doesNotMatch(state.calls[0].prompt, /WITHDRAWN_PRIVATE_NOTE|ENGINEERING_ONLY_NOTE/);
  state.at += 2000; await lab.tick();
  assert.doesNotMatch(state.calls[1].prompt, /EXPIRING_RESEARCH_NOTE|WITHDRAWN_PRIVATE_NOTE|ENGINEERING_ONLY_NOTE/);
  assert.equal(lab.detail('owner', 'memory').status, 'in_review');
});

test('the selected research runner retains a native session while preserving read-only fresh-context flags', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perpetua-research-backend-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'fixture-codex');
  await writeFile(bin, `#!/usr/bin/env node\nlet prompt='';for await(const chunk of process.stdin)prompt+=chunk;const args=process.argv.slice(2);if(args.includes('--ephemeral')||!args.some(value=>value.includes('read-only'))||args.includes('resume')||!prompt.includes('Frozen question'))process.exit(2);console.log(JSON.stringify({type:'thread.started',thread_id:'retained-research-thread'}));console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'bounded answer'}}));\n`);
  await chmod(bin, 0o755);
  const receipts = [];
  assert.equal(await runResearchAgent({ kind: 'codex', bin }, 'Frozen question', undefined, undefined,
    { cwd: root, sessionId: null, onNative: receipt => receipts.push(receipt) }), 'bounded answer');
  assert.equal(receipts.at(-1).nativeSessionId, 'retained-research-thread');
  assert.equal(receipts.at(-1).cwd, root);
});

const researchNativeReceipt = (agent, turn, nativeSessionId) => {
  assert.ok(turn?.cwd, 'research receives a registered directory');
  // A resumed turn keeps the session it was given, as a real agent does.
  turn.onNative?.({ backend: agent.kind, cwd: turn.cwd, nativeSessionId: turn.sessionId ?? nativeSessionId,
    capabilities: { persistent: true, historyReadable: false, resumable: true, openable: false, reason: 'fixture_native_history' } });
};

test('Idea materials are created only for authorized work and retain versioned sources, reports and the native session after restart and parking', async t => {
  const native = [];
  const { lab, state, directory, start, reopen } = await fixture(t, { workspaceRegistry: true,
    agent: async (agent, prompt, _signal, _record, turn) => {
      assert.equal(turn.sessionId, null);
      researchNativeReceipt(agent, turn, 'research-author-native'); native.push({ cwd: turn.cwd });
      return JSON.stringify(report);
    },
  });
  lab.capture('owner', { ideaId: 'durable', messageId: 'durable-message', text: 'Explore a small export capability', originalText: 'Keep the original question unchanged.' });
  await assert.rejects(stat(join(directory, 'lab', 'ideas', 'durable')), { code: 'ENOENT' });
  assert.equal(start('durable', { evidenceRefs: [{ ref: 'https://example.test/release', text: 'A supplied excerpt from the release.' }] }).status, 'accepted');
  await lab.tick(); assert.equal(await lab.tick(), false);
  const ready = lab.detail('owner', 'durable'); assert.equal(ready.status, 'in_review');
  assert.equal(ready.sessions.length, 1, 'only the researcher runs');
  assert.deepEqual(ready.sessions.map(item => item.nativeSessionId), ['research-author-native']);
  assert.equal(native.length, 1);
  // Only intentionally published research material stays inside the lab's
  // project root. Prompts, snapshots, excerpts and native receipts live in
  // separate Owner-scoped evidence outside potentially Git-backed projects.
  const ideaRoot = join(directory, 'lab', 'ideas', 'durable') + '/';
  const evidenceRoot = join(directory, 'data', 'workspace-evidence', 'lab') + '/';
  for (const item of ready.materials) assert.ok(item.path.startsWith(ideaRoot) || item.path.startsWith(evidenceRoot));
  assert.ok(ready.materials.filter(item => /\/(input|prompt|sources|native-output)\./.test(item.relativePath))
    .every(item => item.path.startsWith(evidenceRoot)));
  const source = ready.materials.find(item => item.relativePath.endsWith('/sources.json'));
  const sources = JSON.parse(state.registry.readArtifact(source.id).content);
  assert.equal(sources.references[0].kind, 'provided_excerpt');
  assert.equal(sources.references[0].text, 'A supplied excerpt from the release.');
  const input = ready.materials.find(item => item.relativePath.endsWith('/input.json'));
  assert.match(state.registry.readArtifact(input.id).content, /Keep the original question unchanged/);
  const reportArtifact = ready.materials.find(item => item.relativePath.endsWith('/report.json'));
  const before = await readFile(reportArtifact.path, 'utf8');
  assert.ok(ready.materials.some(item => item.relativePath.endsWith('/report-source-references.json')));
  const outcome = lab.decide('owner', { decisionId: 'park-durable', ideaId: 'durable', expectedVersion: ready.version,
    action: 'park', reason: 'Preserve the evidence while the Owner decides when to continue.', reportDigest: ready.latestReportDigest });
  assert.equal(outcome.state, 'parked');
  const recovered = await reopen(), retained = recovered.lab.detail('owner', 'durable');
  assert.equal(retained.state, 'parked'); assert.equal(retained.materials.length, ready.materials.length);
  assert.equal(await readFile(reportArtifact.path, 'utf8'), before);
  assert.equal(await recovered.lab.tick(), false); assert.equal(state.calls.length, 1);
});

test('a saved research session receipt recovers local bookkeeping without a new invocation or budget charge', async t => {
  const { lab, state, start, reopen } = await fixture(t, { workspaceRegistry: true,
    agent: async (agent, prompt, _signal, _record, turn) => {
      researchNativeReceipt(agent, turn, 'saved-before-local-finalization'); return JSON.stringify(report);
    },
  });
  start('receipt-gap');
  state.storage.db.exec("CREATE TRIGGER fail_local_research_report BEFORE INSERT ON idea_reports BEGIN SELECT RAISE(ABORT,'local receipt write interrupted'); END");
  await lab.tick();
  const failed = lab.detail('owner', 'receipt-gap');
  assert.equal(failed.explorations[0].attempts[0].state, 'unknown');
  assert.equal(failed.sessions[0].uses[0].receipt.outcome, 'completed');
  assert.equal(failed.reports.length, 0); assert.equal(state.calls.length, 1);
  state.storage.db.exec('DROP TRIGGER fail_local_research_report');
  const recovered = await reopen();
  assert.equal(await recovered.lab.tick(), true);
  const ready = recovered.lab.detail('owner', 'receipt-gap');
  assert.equal(ready.reports.length, 1); assert.equal(ready.explorations[0].budget.committedUnits, 1);
  assert.equal(state.calls.length, 1); assert.equal(state.storage.db.prepare("SELECT count(*) AS n FROM department_calls WHERE role='lab.research'").get().n, 1);
  assert.equal(ready.explorations[0].attempts[0].operation_id, failed.explorations[0].attempts[0].operation_id);
});

test('an unknown research call retains its indexed native reference and inputs without automatic replay after restart', async t => {
  const { lab, state, start, reopen } = await fixture(t, { workspaceRegistry: true,
    agent: async (agent, _prompt, _signal, recordUsage, turn) => {
      researchNativeReceipt(agent, turn, 'research-still-unknown');
      recordUsage?.('{"type":"thread.started","thread_id":"research-still-unknown"}');
      return undefined;
    },
  });
  start('unknown-session'); await lab.tick();
  const unknown = lab.detail('owner', 'unknown-session');
  assert.equal(unknown.sessions[0].state, 'unknown');
  assert.equal(unknown.sessions[0].nativeSessionId, 'research-still-unknown');
  assert.ok(unknown.materials.some(item => item.relativePath.endsWith('/input.json')));
  assert.ok(unknown.materials.some(item => item.relativePath.endsWith('/native-output.txt')));
  const recovered = await reopen();
  assert.equal(await recovered.lab.tick(), false); assert.equal(state.calls.length, 1);
  assert.equal(recovered.lab.detail('owner', 'unknown-session').explorations[0].budget.committedUnits, 1);
});

test('a prelaunch material failure retains its input and a retry after memory withdrawal creates a clean successor context', async t => {
  const { lab, state, start, team } = await fixture(t, { workspaceRegistry: true });
  const researcher = team.resolveRecipient({ role: 'researcher' }).employeeId;
  assert.equal(team.memories.record({ employeeId: researcher, memoryId: 'withdraw-on-material-fault', projectId: 'lab',
    text: 'PRIVATE_NOTE_WITHDRAWN_BEFORE_EXECUTION', sourceRef: 'owner:note', sourceDigest: digest('owner:note'),
    validUntil: state.at + 60_000 }).status, 'recorded');
  const save = state.registry.saveArtifact.bind(state.registry);
  let fail = true;
  state.registry.saveArtifact = input => {
    if (fail && input.relativePath.endsWith('/prompt.txt')) { fail = false; throw new Error('fixture material write failure'); }
    return save(input);
  };
  start('material-fault'); await lab.tick();
  const interrupted = lab.detail('owner', 'material-fault');
  assert.equal(state.calls.length, 0); assert.equal(interrupted.explorations[0].budget.committedUnits, 0);
  assert.ok(interrupted.materials.some(item => item.relativePath.endsWith('/input.json')));
  const oldRef = interrupted.sessions[0].sessionRef;
  team.memories.withdraw({ employeeId: researcher, memoryId: 'withdraw-on-material-fault' });
  await lab.tick();
  const delivered = lab.detail('owner', 'material-fault');
  assert.equal(state.calls.length, 1); assert.doesNotMatch(state.calls[0].prompt, /PRIVATE_NOTE_WITHDRAWN_BEFORE_EXECUTION/);
  const successor = delivered.sessions.find(item => item.predecessorSessionRef === oldRef);
  assert.ok(successor); assert.equal(delivered.reports.length, 1);
  const prompts = delivered.materials.filter(item => item.sessionRef === successor.sessionRef && item.relativePath.endsWith('/prompt.txt'));
  assert.equal(prompts.length, 1); assert.doesNotMatch(state.registry.readArtifact(prompts[0].id).content, /PRIVATE_NOTE_WITHDRAWN_BEFORE_EXECUTION/);
});

test('reconciled unknown native research releases exactly its own session writer for bounded retry', async t => {
  let count = 0;
  const { lab, state, start, reopen } = await fixture(t, { workspaceRegistry: true,
    agent: async (agent, prompt, _signal, _record, turn) => {
      count++;
      researchNativeReceipt(agent, turn, 'reconcile-native-' + count);
      return count === 1 ? undefined : JSON.stringify(report);
    },
  });
  start('native-recovery', { maxAttempts: 4 });
  await lab.tick();
  const interrupted = lab.detail('owner', 'native-recovery');
  const attempt = interrupted.explorations[0].attempts[0];
  const old = interrupted.sessions.find(item => item.uses.some(use => use.operationId === attempt.operation_id));
  assert.equal(old.state, 'unknown');
  const restarted = await reopen();
  assert.equal(await restarted.lab.tick(), false, 'unknown native execution cannot start twice after restart');
  const evidence = digest('verified old native PID has stopped');
  assert.equal(restarted.lab.reconcile('owner', { ideaId: 'native-recovery', attemptId: attempt.id,
    evidenceDigest: evidence, processStopped: true, usedUnits: 1 }).status, 'reconciled');
  const settled = state.registry.session(old.sessionRef);
  assert.equal(settled.uses[0].state, 'finished', 'the same native writer must be reconciled before a new attempt starts');
  assert.equal(settled.uses[0].receipt.reason, 'process_stop_reconciled');
  await restarted.lab.tick(); await restarted.lab.tick();
  assert.equal(count, 2, 'research retries once and nothing reviews it');
  assert.equal(restarted.lab.detail('owner', 'native-recovery').status, 'in_review');
});

test('the lab checks for itself that a DSH research turn whose end was missed has stopped, then goes on', async t => {
  let count = 0;
  const probes = [];
  const { lab, state, start } = await fixture(t, { workspaceRegistry: true, forceKind: 'dsh',
    agent: async (agent, prompt, _signal, _record, turn) => {
      count++;
      researchNativeReceipt(agent, turn, 'self-check-native-' + count);
      return count === 1 ? undefined : JSON.stringify(report);
    },
  });
  start('self-check', { maxAttempts: 4, deadline: state.at + 4 * 3600_000, reviewAt: state.at + 3 * 3600_000 });
  await lab.tick();
  assert.equal(lab.detail('owner', 'self-check').status, 'blocked');
  let running = true;
  state.dshRunning = id => { probes.push(id); return running; };
  assert.equal(await lab.tick(), false, 'still running in DSH: left alone');
  assert.deepEqual(probes, ['self-check-native-1']);
  assert.deepEqual([lab.detail('owner', 'self-check').status, lab.detail('owner', 'self-check').statusNote], ['in_progress', '研究 · DSH 还在跑'],
    'research DSH still works on is shown in progress, not stuck');
  assert.equal(lab.list('owner').find(idea => idea.id === 'self-check').statusNote, '研究 · DSH 还在跑');
  assert.equal(await lab.tick(), false); assert.equal(probes.length, 1, 'asked at most once a minute');
  running = false; state.at += 61_000;
  assert.equal(await lab.tick(), true, 'idle in DSH: settled without asking the 老板');
  const old = lab.detail('owner', 'self-check').sessions.find(item => item.nativeSessionId === 'self-check-native-1');
  assert.equal(old.uses[0].state, 'finished');
  await lab.tick(); await lab.tick();
  assert.equal(count, 2, 'the research goes on once');
  assert.equal(lab.detail('owner', 'self-check').status, 'in_review');
});

test('an unobservable research turn cannot release resources merely because it is old', async t => {
  let count = 0;
  const { lab, state, start } = await fixture(t, { workspaceRegistry: true,
    agent: async (agent, prompt, _signal, _record, turn) => {
      count++;
      researchNativeReceipt(agent, turn, 'stale-native-' + count);
      return count === 1 ? undefined : JSON.stringify(report);
    },
  });
  start('stale-turn', { maxAttempts: 4, deadline: state.at + 4 * 3600_000, reviewAt: state.at + 3 * 3600_000 });
  await lab.tick();
  assert.equal(await lab.tick(), false, 'a codex turn of a minute ago may still run');
  state.at += 91 * 60_000;
  assert.equal(await lab.tick(), false);
  const unresolved = lab.detail('owner', 'stale-turn').explorations[0].attempts[0];
  assert.equal(unresolved.state, 'unknown');
  assert.equal(state.storage.db.prepare('SELECT state FROM local_placements WHERE dispatch_id=?').get(unresolved.dispatch_id).state, 'release_pending');
  assert.equal(count, 1);
  assert.equal(lab.reconcile('owner', { ideaId:'stale-turn', attemptId: unresolved.id, processStopped:true,
    evidenceDigest:digest('confirmed original test worker exit'), usedUnits:1 }).status, 'reconciled');
  await lab.tick(); await lab.tick();
  assert.equal(count, 2);
});

test('research a restart found running is checked by the lab too, though the run carries no wait reason', async t => {
  let count = 0;
  const { lab, state, start, reopen } = await fixture(t, { agent: async () => { count++; return JSON.stringify(report); } });
  start('restarted', { maxAttempts: 4, deadline: state.at + 4 * 3600_000, reviewAt: state.at + 3 * 3600_000 });
  // The daemon stopped mid-turn: the dispatch was running and the run waits on nothing.
  const db = state.storage.db;
  const attempt = db.prepare('SELECT a.id,a.dispatch_id,a.task_id FROM idea_exploration_attempts a').get();
  db.prepare("UPDATE dispatches SET state='claimed',lease_owner='old-daemon',lease_epoch=lease_epoch+1,lease_expires_at=? WHERE id=?")
    .run(state.at + 600_000, attempt.dispatch_id);
  db.prepare("UPDATE dispatches SET state='running',launch_committed_at=? WHERE id=?").run(state.at, attempt.dispatch_id);
  db.prepare("UPDATE tasks SET state='running' WHERE id=?").run(attempt.task_id);
  db.prepare('UPDATE idea_exploration_attempts SET started_at=? WHERE id=?').run(state.at, attempt.id);
  const restarted = await reopen();
  assert.equal(state.storage.db.prepare('SELECT state FROM dispatches WHERE id=?').get(attempt.dispatch_id).state, 'unknown');
  assert.equal(state.storage.db.prepare('SELECT wait_reason FROM idea_explorations').get().wait_reason, null);
  assert.equal(await restarted.lab.tick(), false, 'a turn of a moment ago may still run');
  state.at += 91 * 60_000;
  assert.equal(await restarted.lab.tick(), false, 'age after restart is still not a receipt');
  assert.equal(restarted.lab.reconcile('owner', { ideaId:'restarted', attemptId:attempt.id, processStopped:true,
    evidenceDigest:digest('confirmed original externally observed test worker exit'), usedUnits:0 }).status, 'reconciled');
  await restarted.lab.tick(); await restarted.lab.tick();
  assert.equal(count, 1, 'the research went on once');
  assert.equal(restarted.lab.detail('owner', 'restarted').status, 'in_review');
});

test('a DSH research turn that finished after the call stopped waiting keeps its reply instead of running again', async t => {
  let count = 0;
  const { lab, state, start } = await fixture(t, { workspaceRegistry: true, forceKind: 'dsh',
    agent: async (agent, prompt, _signal, _record, turn) => {
      count++;
      researchNativeReceipt(agent, turn, 'late-native-' + count);
      turn.onDshTurn({ afterSeq: count, promptDigest: digest('prompt ' + count) });
      return undefined;
    },
  });
  start('late-reply', { maxAttempts: 4, deadline: state.at + 4 * 3600_000, reviewAt: state.at + 3 * 3600_000 });
  await lab.tick();
  assert.equal(lab.detail('owner', 'late-reply').status, 'blocked');
  state.dshRunning = () => false;
  const asked = [];
  state.observeDshTurn = (id, checkpoint) => {
    assert.equal(checkpoint.afterSeq, count);
    assert.equal(checkpoint.promptDigest, digest('prompt ' + count));
    asked.push(id);
    return asked.length === 1 ? { state: 'idle' } : { state: 'completed', text: JSON.stringify(report) };
  };
  assert.equal(await lab.tick(), true, 'a reply that is not a report settles the turn as stopped');
  assert.deepEqual(asked, ['late-native-1']);
  await lab.tick();
  assert.equal(count, 2, 'research went on once');
  state.at += 61_000;
  assert.equal(await lab.tick(), true);
  assert.deepEqual(asked, ['late-native-1', 'late-native-1'], 'the research resumed the same DSH session');
  assert.equal(count, 2, 'the late reply is kept; the research is not run a third time');
  assert.equal(lab.detail('owner', 'late-reply').status, 'in_review');
  assert.equal(lab.detail('owner', 'late-reply').reports.length, 1);
  const kept = state.storage.db.prepare("SELECT payload FROM outbox WHERE type='idea.execution_self_checked' ORDER BY rowid").all()
    .map(row => JSON.parse(row.payload).evidence);
  assert.deepEqual(kept, ['dsh_checkpoint_terminal', 'dsh_reply_kept']);
});

test('a DSH research turn still running past any research limit is asked to stop, then settled once idle', async t => {
  let count = 0;
  const { lab, state, start } = await fixture(t, { workspaceRegistry: true, forceKind: 'dsh',
    agent: async (agent, prompt, _signal, _record, turn) => {
      count++; researchNativeReceipt(agent, turn, 'stuck-native-' + count);
      return count === 1 ? undefined : JSON.stringify(report);
    },
  });
  start('stuck', { maxAttempts: 4, deadline: state.at + 4 * 3600_000, reviewAt: state.at + 3 * 3600_000 });
  await lab.tick();
  let running = true; const stops = [];
  state.dshRunning = () => running; state.dshStop = id => { stops.push(id); running = false; return true; };
  assert.equal(await lab.tick(), false); assert.deepEqual(stops, [], 'a turn within its limit is left alone');
  state.at += 91 * 60_000;
  assert.equal(await lab.tick(), false); assert.deepEqual(stops, ['stuck-native-1']);
  state.at += 61_000;
  assert.equal(await lab.tick(), true, 'stopped and idle: settled');
  await lab.tick(); await lab.tick();
  assert.equal(count, 2);
});

test('a research turn keeps its dispatch lease while the call still waits on it', async t => {
  let release;
  const { lab, state, start } = await fixture(t, {
    agent: () => new Promise(resolve => { release = () => resolve(JSON.stringify(report)); }),
  });
  start('long-turn', { deadline: state.at + 4 * 3600_000, reviewAt: state.at + 3 * 3600_000 });
  const ticking = lab.tick();
  while (!release) await new Promise(resolve => setTimeout(resolve, 10));
  const lease = () => state.storage.db.prepare("SELECT d.state,d.lease_expires_at AS at FROM dispatches d JOIN idea_exploration_attempts a ON a.dispatch_id=d.id").get();
  const first = lease().at;
  state.at += 5_000;
  await new Promise(resolve => setTimeout(resolve, 1_200));
  assert.equal(lease().state, 'running');
  assert.equal(lease().at, state.at + 10_000, 'the lease is renewed before it runs out');
  assert.ok(lease().at > first);
  release(); assert.equal(await ticking, true);
  assert.equal(lab.detail('owner', 'long-turn').status, 'in_review');
});

test('with background turns one long research turn does not hold up the lab', async t => {
  let release;
  const { lab, state, start } = await fixture(t, { backgroundTurns: true,
    agent: () => new Promise(resolve => { release = () => resolve(JSON.stringify(report)); }),
  });
  start('background', { deadline: state.at + 4 * 3600_000, reviewAt: state.at + 3 * 3600_000 });
  assert.equal(await lab.tick(), true, 'the turn starts and tick returns');
  while (!release) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(await lab.tick(), false, 'the lab goes on checking while the turn runs');
  release();
  for (let i = 0; i < 100 && lab.detail('owner', 'background').status !== 'in_review'; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(lab.detail('owner', 'background').status, 'in_review');
});

test('a slow provider check does not hold Lab placement or budget, and parking prevents its eventual launch', async t => {
  let waiting, release;
  const quotaEntered = new Promise(resolve => { waiting=resolve; });
  const quotaResult = new Promise(resolve => { release=resolve; });
  const {lab,state,start} = await fixture(t,{backgroundTurns:true,quota:() => { waiting(); return quotaResult; }});
  start('blocked-provider', {deadline:state.at+300_000});
  assert.equal(await lab.tick(),true);
  await quotaEntered;
  const original = lab.detail('owner','blocked-provider');
  const attempt = original.explorations[0].attempts[0];
  assert.equal(attempt.state,'queued');
  assert.equal(original.explorations[0].budget.committedUnits,0);
  assert.equal(state.storage.db.prepare('SELECT state FROM local_placements WHERE dispatch_id=?').get(attempt.dispatch_id),undefined);
  assert.equal(lab.decide('owner',{ideaId:original.id,decisionId:'park-on-admission',expectedVersion:original.version,
    action:'park',reason:'Do not go ahead'}).status,'decided');
  release();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(lab.detail('owner','blocked-provider').explorations[0].attempts[0].state,'cancelled');
  assert.equal(state.calls.length,0);
});

test('rolling back nested secretary admission cannot abort live Lab work', async t => {
  const entered=Promise.withResolvers(), exited=Promise.withResolvers();
  let observedSignal;
  const {lab,g,state,start}=await fixture(t,{backgroundTurns:true,agent:async (_agent,_prompt,signal)=>{
    observedSignal=signal;
    entered.resolve();
    await new Promise(resolve => signal.addEventListener('abort',resolve,{once:true}));
    exited.resolve();
    return JSON.stringify(report);
  }});
  start('nested-park',{deadline:state.at+180_000});
  await lab.tick();
  await entered.promise;
  const before=lab.detail('owner','nested-park');
  const command={ideaId:before.id,decisionId:'park-rolled-back',expectedVersion:before.version,
    action:'park',reason:'Owner requested parking'};
  assert.throws(()=>g.departmentTransaction(()=>{
    assert.equal(lab.decide('owner',command).status,'decided');
    assert.equal(observedSignal.aborted,false,'an uncommitted command is not a stop signal');
    throw new Error('abort outer state update');
  }),/abort outer state update/);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(observedSignal.aborted,false);
  assert.equal(lab.detail('owner',before.id).explorations[0].attempts[0].state,'running');
  assert.equal(lab.decide('owner',command).status,'decided','the same message may be retried after a rollback');
  assert.equal(observedSignal.aborted,true,'the committed Owner intent signals the exact execution immediately');
  await exited.promise;
  for (let i=0;i<40&&lab.detail('owner',before.id).explorations[0].attempts[0].state!=='cancelled';i++)
    await new Promise(resolve=>setTimeout(resolve,5));
  const parked=lab.detail('owner',before.id);
  assert.equal(parked.explorations[0].attempts[0].state,'cancelled');
  assert.equal(parked.reports.length,0);
});

test('parking a concluded idea leaves its finished exploration and conclusion report untouched', async t => {
  const { lab, state, start } = await fixture(t);
  start('concluded'); await lab.tick(); await lab.tick();
  const done = lab.detail('owner', 'concluded'), run = done.explorations[0];
  assert.ok(run.finished_at); assert.equal(run.stopped_at, null);
  const reports = () => state.storage.db.prepare(`SELECT report_id,superseded_at FROM department_reports
    WHERE owner_id='owner' AND json_extract(body,'$.causationId')=?`).all(run.id);
  const before = reports();
  lab.decide('owner', { decisionId: 'park-concluded', ideaId: 'concluded', expectedVersion: done.version, action: 'park', reason: 'Decide later.' });
  const after = lab.detail('owner', 'concluded').explorations[0];
  assert.equal(after.stopped_at, null); assert.equal(after.version, run.version);
  assert.deepEqual(reports(), before, 'no extra stop report and the conclusion stays current');
});

test('a review date without a condition resumes the parked idea when it is due', async t => {
  const { lab, state, start } = await fixture(t);
  start('review-date');
  const before = lab.detail('owner', 'review-date');
  lab.decide('owner', { decisionId: 'park-until', ideaId: 'review-date', expectedVersion: before.version, action: 'park',
    reason: 'Look again later.', reviewAt: state.at + 10_000 });
  const parked = lab.detail('owner', 'review-date');
  assert.equal(lab.decide('owner', { decisionId: 'early', ideaId: 'review-date', expectedVersion: parked.version, action: 'resume',
    reason: 'Too early.' }).reason, 'idea_review_not_due');
  assert.equal(await lab.tick(), false); assert.equal(state.calls.length, 0);
  state.at += 20_000;
  assert.equal(await lab.tick(), true);
  assert.equal(state.calls.length, 1, 'the remaining scope runs without a new evidence event');
  assert.equal(lab.detail('owner', 'review-date').state, 'proposed');
  assert.equal(lab.detail('owner', 'review-date').status, 'in_review');
});

test('a prototype scope carries no acceptance check', async t => {
  const { start } = await fixture(t);
  assert.throws(() => start('bad-check', { mode: 'prototype', maxUnits: 6, maxAttempts: 6,
    prototype: { projectId: 'engineering', goal: 'Build the smallest export', check: 'export.test.mjs', maxUnits: 2 } }));
});

test('a claim released by recovery keeps its held reservation and is not admitted against the budget twice', async t => {
  const { lab, state, start } = await fixture(t);
  assert.equal(start('recovered-claim').status, 'accepted');
  const db = state.storage.db;
  const attempt = db.prepare(`SELECT a.dispatch_id AS dispatchId,t.reserve_units AS reserve,x.id AS runId FROM idea_exploration_attempts a
    JOIN tasks t ON t.id=a.task_id JOIN idea_explorations x ON x.id=a.exploration_id ORDER BY a.started_at DESC LIMIT 1`).get();
  // Recovery returns the dispatch to queued and leaves the reservation held; the run has room for exactly that one reservation.
  db.prepare("INSERT INTO reservations(dispatch_id,owner_id,project_id,amount,state) VALUES(?,?,?,?,'held')")
    .run(attempt.dispatchId, 'owner', 'lab', attempt.reserve);
  db.prepare('UPDATE idea_explorations SET max_units=? WHERE id=?').run(attempt.reserve, attempt.runId);
  assert.equal(await lab.tick(), true);
  assert.equal(state.calls.length, 1, 'the recovered attempt runs instead of stopping at its own reservation');
  assert.notEqual(lab.detail('owner', 'recovered-claim').explorations[0].stop_reason, 'budget_limit');
});

test('reports waiting for a review before reviews were removed go straight to the 老板 after the upgrade', async t => {
  const { lab, state, start, team, reopen } = await fixture(t);
  // The old flow: the report was delivered but the run waited for a verdict instead of concluding.
  lab.conclude = () => false;
  start('legacy-owner'); start('legacy-review');
  await lab.tick(); await lab.tick();
  assert.equal(state.calls.length, 2);
  const db = state.storage.db;
  const owner = lab.detail('owner', 'legacy-owner').explorations[0];
  db.prepare("UPDATE idea_explorations SET wait_reason='owner_review_required' WHERE id=?").run(owner.id);
  const pending = lab.detail('owner', 'legacy-review'), run = pending.explorations[0];
  const reviewer = team.resolveRecipient({ role: 'reviewer' }).employeeId;
  db.prepare('UPDATE idea_explorations SET reviewer_id=? WHERE id=?').run(reviewer, run.id);
  db.prepare('INSERT INTO plans(id,owner_id,project_id,goal_id,goal_version,wake_generation,justification,created_at) VALUES(?,?,?,?,?,?,?,?)')
    .run('legacy-review-attempt', 'owner', run.project_id, run.goal_id, 1, run.version, 'Legacy independent review', state.at);
  db.prepare(`INSERT INTO tasks(id,owner_id,project_id,plan_id,goal_id,goal_version,state,criteria,instruction,mandate_version,reserve_units,created_at,updated_at)
    VALUES(?,?,?,?,?,1,'queued',?,?,1,1,?,?)`).run('legacy-review-task', 'owner', run.project_id, 'legacy-review-attempt', run.goal_id,
    JSON.stringify({ kind: 'ideaExploration', stage: 'review', explorationId: run.id, commitmentId: run.commitment_id, employeeId: reviewer }),
    run.question, state.at, state.at);
  db.prepare("INSERT INTO dispatches(id,owner_id,project_id,task_id,attempt,operation_id,state) VALUES(?,?,?,?,1,?,'queued')")
    .run('legacy-review-dispatch', 'owner', run.project_id, 'legacy-review-task', 'legacy-review-operation');
  db.prepare(`INSERT INTO idea_exploration_attempts(id,owner_id,idea_id,exploration_id,task_id,dispatch_id,employee_id,stage,generation,attempt,report_id)
    VALUES(?,?,?,?,?,?,?,'review',?,2,?)`).run('legacy-review-attempt', 'owner', 'legacy-review', run.id, 'legacy-review-task',
    'legacy-review-dispatch', reviewer, run.version, pending.latestReportId);
  // Rebuild the actual pre-migration schema instead of hand-removing newer columns. New unrelated migrations
  // must not break this fixture, while the old queued review and its linked rows must survive the rebuild.
  const labVersion = (await historicalMigrations()).findIndex(sql => sql.includes("wait_reason='owner_review_required'")) + 1;
  assert.ok(labVersion > 60, 'the lab migration is found in the product migration array');
  const recovered = await reopen(labVersion - 1), upgraded = state.storage.db;
  assert.equal(upgraded.prepare("SELECT state FROM dispatches WHERE id='legacy-review-dispatch'").get().state, 'cancelled');
  assert.equal(upgraded.prepare("SELECT state FROM tasks WHERE id='legacy-review-task'").get().state, 'cancelled');
  assert.equal(upgraded.prepare('SELECT wait_reason FROM idea_explorations WHERE id=?').get(owner.id).wait_reason, null);
  for (const ideaId of ['legacy-owner', 'legacy-review']) assert.equal(recovered.lab.detail('owner', ideaId).statusLabel, 'In Review');
  assert.equal(await recovered.lab.tick(), true);
  for (const ideaId of ['legacy-owner', 'legacy-review']) {
    const ready = recovered.lab.detail('owner', ideaId);
    assert.deepEqual([ready.phase, ready.status], ['conclusion', 'in_review'], ideaId);
    assert.equal(upgraded.prepare('SELECT count(*) AS n FROM open_commitments WHERE id=?').get(ready.explorations[0].commitment_id).n, 0);
  }
  assert.equal(await recovered.lab.tick(), false);
  assert.equal(state.calls.length, 2, 'the cancelled review never runs');
});

test('research runs in the lab folder as one titled DSH workspace, each idea a titled session', async t => {
  const { lab, state, start } = await fixture(t, { workspaceRegistry: true });
  const turns = [];
  state.agent = async (_agent, _prompt, _signal, _record, turn) => { turns.push(turn); return JSON.stringify(report); };
  start('one-lab', { maxUnits: 4, maxAttempts: 2 }); await lab.tick();
  assert.equal(turns.length, 1);
  assert.equal(turns[0].cwd, state.registry.projectDirectory('lab').path, 'the idea runs in the lab folder, not its own');
  assert.equal(turns[0].workspaceTitle, '实验室');
  assert.match(turns[0].title, /^研究：/);
  assert.equal(lab.detail('owner', 'one-lab').status, 'in_review');
});

test('production Lab recovers a checkpointed DSH report from local journal once, without repeating the call', async t => {
  const id = 'session-49ce8a5b-1234-4321-abcd-1234567890ab';
  const prompt = 'sanitized frozen Lab request';
  const previousHome = process.env.DSH_HOME;
  const { start, lab, state, directory, reopen } = await fixture(t, { workspaceRegistry:true, forceKind:'dsh', useProductionJournal:true,
    agent: async (agent, _prompt, _signal, _record, turn) => {
      researchNativeReceipt(agent, turn, id);
      turn.onDshTurn({ afterSeq:3, promptDigest:digest(prompt) });
      return undefined;
    },
  });
  process.env.DSH_HOME = join(directory, 'journal');
  t.after(() => { if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome; });
  start('persisted-lab-receipt', {maxAttempts:1, maxUnits:1, deadline:state.at + 300_000, reviewAt:state.at + 200_000});
  assert.equal(await lab.tick(), true);
  const get = instance => instance.detail('owner','persisted-lab-receipt');
  assert.equal(get(lab).reports.length, 0);
  const folder = join(process.env.DSH_HOME, 'sessions', 'fixture', id);
  await mkdir(folder, {recursive:true});
  const header = {type:'session',id,version:4,seq:3};
  const frames = [header, {seq:4,type:'turn/start',data:{turn:1}},
    {seq:5,type:'user/message',data:{role:'user',source:{kind:'user'},content:[{type:'text',text:prompt}]}},
    {seq:6,type:'assistant/message',data:{turn:1,message:{role:'assistant',content:[{type:'text',text:JSON.stringify(report)}]}}}];
  const save = events => writeFile(join(folder,'session.v4.jsonl'),events.map(frame=>JSON.stringify(frame)+'\n').join(''));
  await save(frames);
  const {lab:restarted} = await reopen();
  assert.equal(await restarted.tick(),false,'partial log does not prove the turn finished');
  assert.equal(get(restarted).reports.length,0);
  await save([...frames,{seq:7,type:'turn/end',data:{turn:1,reason:{kind:'completed'}}}]);
  state.at += 61_000;
  assert.equal(await restarted.tick(),true);
  assert.equal(get(restarted).reports.length,1);
  assert.equal(get(restarted).status,'in_review');
  assert.equal(get(restarted).sessions[0].uses[0].state,'finished');
  assert.equal(get(restarted).sessions[0].uses[0].receipt.outcome,'completed');
  assert.ok(get(restarted).sessions[0].uses[0].receipt.outputRef);
  await restarted.tick(); await restarted.tick();
  assert.equal(get(restarted).reports.length,1);
  assert.equal(state.calls.length,1);
});
test('stopped Lab exact receipt settles one occupied slot without producing a report or resuming the idea', async t => {
  const nativeId = 'session-aaaa1111-2222-4333-8444-555566667777';
  const checkpoint = { afterSeq: 3, promptDigest: digest('same stopped Lab turn') };
  const { lab, state, start, reopen } = await fixture(t, {
    node: localFixtureNode(1), workspaceRegistry: true, forceKind:'dsh',
    agent: async (agent, _prompt, _signal, _record, turn) => {
      researchNativeReceipt(agent, turn, state.calls.length === 1 ? nativeId : 'session-bbbb1111-2222-4333-8444-555566667777');
      if (state.calls.length === 1) { turn.onDshTurn(checkpoint); return undefined; }
      return JSON.stringify(report);
    },
  });
  start('stop-fresh', { deadline: state.at + 10*60_000 });
  await lab.tick();
  const old = lab.detail('owner', 'stop-fresh');
  const attempt = old.explorations[0].attempts[0];
  assert.equal(attempt.state, 'unknown');
  assert.equal(lab.decide('owner', { ideaId: old.id, decisionId:'park-fresh', expectedVersion:old.version,
    action:'park',reason:'Do not pursue this idea' }).status, 'decided');
  start('independent-after-stop', {deadline:state.at+10*60_000});
  const restarted = await reopen();
  assert.equal(await restarted.lab.tick(), false, 'a stopped goal with an unknown worker still holds capacity');
  assert.equal(restarted.lab.detail('owner','independent-after-stop').waitReason,'lab_capacity');
  assert.equal(state.storage.db.prepare('SELECT state FROM local_placements WHERE dispatch_id=?').get(attempt.dispatch_id).state,'release_pending');
  state.observeDshTurn = (id, key) => {
    assert.equal(id,nativeId);
    assert.deepEqual(key,checkpoint);
    return {state:'completed',text:JSON.stringify(report)};
  };
  state.at += 61_000;
  assert.equal(await restarted.lab.tick(), true, 'observer finds the original exact late receipt after restart');
  const parked = restarted.lab.detail('owner', old.id);
  assert.equal(parked.state, 'parked');
  assert.equal(parked.waitReason, 'parked');
  assert.equal(parked.reports.length, 0);
  assert.equal(parked.materials.some(item=>item.relativePath.endsWith('/report.json')),false,'late text is not a business report');
  assert.equal(parked.sessions[0].uses[0].receipt.reason, 'execution_revoked');
  assert.ok(parked.sessions[0].uses[0].receipt.outputRef, 'native completion stays auditable');
  assert.equal(parked.explorations[0].attempts[0].state,'cancelled');
  assert.equal(parked.explorations[0].attempts[0].output,null,'revoked native content is not in the business attempt');
  assert.equal(parked.explorations[0].attempts[0].execution.state,'stopped');
  const released = state.storage.db.prepare('SELECT state FROM local_placements WHERE dispatch_id=?').get(attempt.dispatch_id);
  const settlement = state.storage.db.prepare('SELECT state,used FROM reservations WHERE dispatch_id=?').get(attempt.dispatch_id);
  assert.equal(released.state,'released');
  assert.equal(settlement.state,'settled'); assert.equal(settlement.used,1);
  assert.equal(state.storage.db.prepare('SELECT count(*) AS n FROM idea_execution_reconciliations WHERE dispatch_id=?').get(attempt.dispatch_id).n, 1);
  await restarted.lab.tick(); await restarted.lab.tick();
  assert.equal(restarted.lab.detail('owner','independent-after-stop').reports.length,1);
  assert.equal(state.calls.length, 2, 'only the independent idea starts after the slot is returned');
  assert.equal(state.storage.db.prepare('SELECT count(*) AS n FROM idea_execution_reconciliations WHERE dispatch_id=?').get(attempt.dispatch_id).n, 1);
});

test('deadline during async receipt observation releases the worker but cannot adopt old research', async t => {
  let observed, release;
  const inProbe = new Promise(resolve => { observed=resolve; });
  const result = new Promise(resolve => {release=resolve;});
  const { lab,state,start } = await fixture(t,{workspaceRegistry:true,forceKind:'dsh',
    agent: async (agent,_prompt,_signal,_record,turn) => {
      researchNativeReceipt(agent,turn,'session-aaaa9999-2222-4333-8444-555566667777');
      turn.onDshTurn({afterSeq:3,promptDigest:digest('race')});
      return undefined;
    }});
  start('deadline-race', {deadline:state.at+120_000,reviewAt:state.at+30_000});
  await lab.tick();
  state.observeDshTurn = () => { observed(); return result; };
  const pendingTick=lab.tick();
  await inProbe;
  state.at+=121_000;
  release({state:'completed',text:JSON.stringify(report)});
  assert.equal(await pendingTick,true);
  await lab.tick();
  const view=lab.detail('owner','deadline-race');
  assert.equal(view.explorations[0].stop_reason,'deadline');
  assert.equal(view.explorations[0].attempts[0].state,'cancelled');
  assert.equal(view.explorations[0].attempts[0].execution.state,'stopped');
  assert.equal(view.reports.length,0);
  assert.equal(state.calls.length,1);
});

test('a prototype missing a child after restart retries only the same key on an idempotent bridge', async t => {
  let accept=false;
  const submits=[];
  const jobs = new Map();
  const prototype={ submitIdempotent:true,
    submit: async r=>{
      submits.push(r);
      if (!accept) throw new Error('Crash between launch intent and child creation');
      if (!jobs.has(r.operationId)) jobs.set(r.operationId,{reportId:'single-child'});
      return jobs.get(r.operationId);
    },
    find:(_owner,id)=>jobs.get(id), inspect:()=>({state:'completed',usedUnits:1,evidence:{artifact:'bounded'},processStopped:true}), stop:()=>{}
  };
  const {lab,state,start,reopen}=await fixture(t,{prototype});
  start('not-yet-dispatched-child',{mode:'prototype',maxUnits:3,maxAttempts:2,deadline:state.at+10*60_000,
    prototype:{projectId:'engineering',goal:'Create one bounded fixture.',maxUnits:2}});
  await lab.tick();
  const before=lab.detail('owner','not-yet-dispatched-child').explorations[0];
  assert.equal(before.attempts[0].state,'unknown'); assert.equal(before.attempts[0].execution.state,'unknown');
  assert.equal(before.budget.committedUnits, 2);
  const restart=await reopen();
  accept=true;
  await restart.lab.tick(); await restart.lab.tick(); await restart.lab.tick();
  const done=restart.lab.detail('owner','not-yet-dispatched-child');
  assert.deepEqual(submits.map(r=>r.operationId),[before.attempts[0].operation_id,before.attempts[0].operation_id]);
  assert.deepEqual(submits[0].scope,submits[1].scope);
  assert.equal(jobs.size,1);
  assert.equal(done.reports.length,1);
  assert.equal(done.explorations[0].budget.committedUnits,2, 'one child and one research unit, no duplicate parent reservation');
  assert.equal(done.explorations[0].attempts[0].execution.state,'completed');
});

test('editorial reuses only a current settled Lab report version, not an accepted or parked ticket', async t => {
  const {lab,state,start}=await fixture(t);
  const first=start('editorial-handoff',{deadline:state.at+300_000});
  const ticket = new TicketIndex(state.storage.db,'owner',()=>state.at).get(first.ticketKey);
  assert.equal(resolveLabEditorialReport(state.storage.db,'owner',ticket.key),undefined,'work admission alone is not material');
  await lab.tick();
  const ready=lab.detail('owner','editorial-handoff');
  const pinned=resolveLabEditorialReport(state.storage.db,'owner',ticket.key);
  assert.deepEqual(pinned?.body,report);
  assert.equal(pinned.reportId,ready.reports[0].id);
  assert.equal(pinned.digest,ready.reports[0].digest);
  assert.equal(resolveLabEditorialReport(state.storage.db,'other-owner',ticket.key),undefined);
  assert.equal(lab.observe('owner',{ideaId:ready.id,eventId:'source-new-evidence',evidenceDigest:digest('latest outcomes'),
    summary:'New evidence invalidates this conclusion as current material.'}).status,'observed');
  assert.equal(resolveLabEditorialReport(state.storage.db,'owner',ticket.key),undefined,'new evidence invalidates the old report version');
  assert.equal(lab.decide('owner',{ideaId:ready.id,decisionId:'park-editorial-source',action:'park',reason:'Stop sharing this result.',expectedVersion:ready.version}).status,'decided');
  assert.equal(resolveLabEditorialReport(state.storage.db,'owner',ticket.key),undefined);
});

test('user journey: an idea allocates one actual Engineering ticket, recovers its lost acknowledgement, and hands its settled report onward', async t => {
  let delivery, lostAck = true, dispatchedRequest;
  const prototype = {
    submitIdempotent:true,
    async submit(request) {
      dispatchedRequest = { projectId:request.scope.projectId, goal:request.scope.goal, workspace:'worktree',
        session:{mode:'new'}, operationId:request.operationId, correlationId:request.explorationId, parentExplorationId:request.explorationId };
      const receipt = await delivery.dispatch(dispatchedRequest);
      if (!receipt.reportId) throw new PrototypeNotStarted(receipt.reason);
      if (lostAck) { lostAck = false; throw new Error('simulated transport acknowledgment loss after Engineering committed'); }
      return { reportId:receipt.reportId };
    },
    find(owner, op) {
      const row=state.storage.db.prepare('SELECT report_id FROM engineering_delivery WHERE owner_id=? AND operation_id=?').get(owner,op);
      return row ? {reportId:row.report_id} : undefined;
    },
    inspect(owner,id) { return engineeringPrototypeStatus(state.storage.db,owner,id); },
    stop(owner,reportId,note) { delivery.cancel({reportId,attempt:1,note}); }
  };
  const {lab,state,start,directory,g,reopen}=await fixture(t,{prototype,workspaceRegistry:true});
  const repo=join(directory,'engineering');
  const git=(...args)=>execFileSync('git',['-C',repo,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],{encoding:'utf8'});
  git('init','-q'); await writeFile(join(repo,'value.mjs'),'export default 0;\n'); git('add','.'); git('commit','-qm','Seed');
  let engineeringRuns=0,enter,allowStart,confirmActivity,allowFinish;
  const entered=new Promise(resolve=>{enter=resolve;});
  const startGate=new Promise(resolve=>{allowStart=resolve;});
  const activity=new Promise(resolve=>{confirmActivity=resolve;});
  const finishGate=new Promise(resolve=>{allowFinish=resolve;});
  const openDelivery=governance=>new EngineeringDelivery(state.storage.db,governance,'owner',
    ()=>({kind:'codex',bin:'fixture-codex'}), async()=>{}, async(_agent,cwd,prompt,_signal,_record,turn)=>{
      assert.notEqual(cwd,repo, 'prototype edits only an isolated worktree');
      assert.doesNotMatch(prompt,/推送分支并开 PR/);
      engineeringRuns++;
      turn.onNative?.({backend:'codex',nativeSessionId:'exact-prototype-native',cwd:turn.cwd});
      enter();await startGate;
      turn.started?.(); confirmActivity();
      await finishGate;
      await writeFile(join(cwd,'value.mjs'),'export default 1;\n');
      return '原型将值改为 1。\n执行目录：'+cwd;
    },()=>state.at,{workspaces:state.registry});
  delivery=openDelivery(g);
  const first=start('journey-prototype',{mode:'prototype',deadline:state.at+300_000,maxUnits:3,
    prototype:{projectId:'engineering',goal:'Try one isolated change.',maxUnits:1}});
  await lab.tick();
  const noAck=lab.detail('owner','journey-prototype').explorations[0].attempts[0];
  assert.equal(noAck.state,'unknown'); assert.equal(noAck.external_ref,null);
  const child = state.storage.db.prepare('SELECT * FROM engineering_delivery WHERE owner_id=? AND operation_id=?').get('owner',noAck.operation_id);
  assert.ok(child.ticket_key, 'Engineering allocated a durable ticket before acknowledgment was lost');
  const restarted=await reopen();
  delivery=openDelivery(restarted.g);
  const replay=await delivery.dispatch(dispatchedRequest);
  assert.equal(replay.status,'duplicate'); assert.equal(replay.reportId,child.report_id);
  await restarted.lab.tick();
  assert.equal(restarted.lab.detail('owner','journey-prototype').explorations[0].attempts[0].external_ref,child.report_id);
  const view=()=>restarted.lab.detail('owner','journey-prototype');
  await restarted.lab.reconcileInFlight();
  assert.equal(view().status,'todo','linked child is not active merely because it was accepted');
  const worker=delivery.next();
  try {
    await Promise.race([entered,worker.then(()=>assert.fail('Child exited before fixture gate'))]);
    await restarted.lab.reconcileInFlight();
    assert.equal(engineeringPrototypeStatus(state.storage.db,'owner',child.report_id).state,'queued');
    assert.equal(view().status,'todo','native session identity is not actual activity');
    allowStart();await activity;
    await restarted.lab.reconcileInFlight();
    assert.equal(engineeringPrototypeStatus(state.storage.db,'owner',child.report_id).state,'running');
    assert.equal(view().status,'in_progress');
    // Even a previously active child is not still progressing if the current receipt is absent.
    const update=state.storage.db.prepare('UPDATE engineering_delivery SET state=?,wait_reason=? WHERE report_id=?');
    update.run('awaiting_worker','dsh_status_unavailable',child.report_id);
    assert.equal(engineeringPrototypeStatus(state.storage.db,'owner',child.report_id).state,'unknown');
    // DSH reporting the original turn still at work is progress, not a lost receipt.
    update.run('awaiting_worker','dsh_still_running',child.report_id);
    assert.equal(engineeringPrototypeStatus(state.storage.db,'owner',child.report_id).state,'running');
    update.run('running',null,child.report_id);
  } finally { allowStart();allowFinish();await worker; }
  assert.equal(engineeringPrototypeStatus(state.storage.db,'owner',child.report_id).state,'completed',
    'a local prototype hands its verified result directly back to Lab');
  for (let step=0;step<4;step++) await restarted.lab.tick();
  const ready=view();
  assert.equal(engineeringRuns,1);
  assert.equal(ready.explorations[0].attempts[0].execution.state,'completed');
  assert.equal(ready.explorations[0].budget.committedUnits,2);
  assert.equal(ready.reports.length,1);
  assert.equal(resolveLabEditorialReport(state.storage.db,'owner',first.ticketKey)?.reportId,ready.reports[0].id);
  assert.match(await readFile(join(repo,'value.mjs'),'utf8'),/default 0/);
});

test('Lab leaves a queued research turn in Todo until exact native activity and does not block new work behind its old probe',{timeout:15_000},async t=>{
  const {state,lab,start,send,directory}=await fixture(t,{workspaceRegistry:true,forceKind:'dsh',backgroundTurns:true});
  const separate=join(directory,'second-lab');
  await mkdir(separate);
  send('second-lab','CreateProject',{title:'Second laboratory',workspace:separate});
  send('second-lab','ActivateCharter',{purpose:'Independent second test',reportIntervalMs:60_000});
  send('second-lab','RecordProjectDirective',{kind:'handover',payload:{department:'lab'}});
  let turnA,allowActivity,allowFinish,probeStarted,resolveProbe;
  const activityGate=new Promise(resolve=>{allowActivity=resolve;});
  const finishGate=new Promise(resolve=>{allowFinish=resolve;});
  const probeGate=new Promise(resolve=>{resolveProbe=resolve;});
  const probeEntry=new Promise(resolve=>{probeStarted=resolve;});
  t.after(()=>{allowActivity();allowFinish();resolveProbe(undefined);});
  const until=async(check)=>{
    for(let n=0;n<150;n++){
      if (check()) return;
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert.fail('Lab fixture did not reach expected stage');
  };
  let callCount=0;
  state.agent=async (_agent,_prompt,_signal,_record,turn)=>{
    const n=++callCount;
    turn.onNative?.({nativeSessionId:'lab-activity-'+n,backend:'dsh',cwd:turn.cwd});
    turn.onDshTurn?.({afterSeq:12,promptDigest:digest('Lab activity '+n)});
    if(n===1){turnA=turn;await activityGate;turn.onStarted?.();await finishGate;return undefined;}
    turn.onStarted?.();return JSON.stringify(report);
  };
  state.observeDshTurn=async()=>{probeStarted();return probeGate;};
  assert.equal(start('old-probe').status,'accepted');
  // Do not occupy an idea-specific Work lane or claim activity while quota has not cleared.
  let releaseQuota;
  state.quota=()=>new Promise(resolve=>{releaseQuota=resolve;});
  await lab.tick(undefined,false);
  await until(()=>releaseQuota);
  assert.equal(lab.detail('owner','old-probe').status,'todo');
  assert.equal(callCount,0);
  releaseQuota();state.quota=async()=>{};
  await until(()=>turnA);
  const before=lab.detail('owner','old-probe');
  assert.equal(before.status,'todo');
  assert.equal(before.attemptState,'launch_committed');
  allowActivity();
  await until(()=>lab.detail('owner','old-probe').status==='in_progress');
  allowFinish();
  await until(()=>lab.detail('owner','old-probe').attemptState==='unknown');
  const priorCheck=lab.reconcileInFlight();
  await Promise.race([probeEntry,priorCheck.then(()=>assert.fail('Expected the exact old DSH probe to still be pending'))]);
  assert.equal(start('new-ready',{projectId:'second-lab'}).status,'accepted');
  assert.equal(await lab.tick(undefined,false),true);
  await until(()=>callCount===2);
  assert.equal(await lab.tick(undefined,false),false);
  resolveProbe(undefined);
  await priorCheck;
  await until(()=>lab.detail('owner','new-ready').status==='in_review');
  assert.equal(lab.detail('owner','old-probe').status,'blocked');
  assert.equal(callCount,2,'background probe did not redispatch the old turn');
});

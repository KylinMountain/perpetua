import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from '../dist/core/storage.js';
import { Governance } from '../dist/core/governance.js';
import { EmployeeTeam } from '../dist/core/employee-team.js';
import { EngineeringDelivery } from '../dist/core/engineering-delivery.js';
import { SecretaryAgent, workingNotes } from '../dist/core/secretary-agent.js';
import { IdeaExploration } from '../dist/core/idea-exploration.js';

const conclusion = { summary: 'The result is unchanged: demand is still unverified.', facts: [], inferences: ['A small validation may help.'],
  unknowns: ['Demand'], counterEvidence: [], recommendation: { action: 'validate', reason: 'Demand remains unknown.',
    nextStep: 'One bounded validation.', estimatedUnits: 1, stopCondition: 'Stop after that validation.' } };

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'perpetua-intents-'));
  const storage = await Storage.open(':memory:'); let at = Date.now();
  t.after(() => { storage.close(); return rm(directory, { recursive: true, force: true }); });
  const g = new Governance(storage, { now: () => at });
  new EmployeeTeam(storage.db, 'owner', () => at).initializeDefaults();
  for (const [projectId, department] of [['engineering', 'engineering'], ['lab', 'lab']]) {
    for (const [type, payload] of [['CreateProject', { title: projectId, workspace: directory }],
      ['ActivateCharter', { purpose: 'Finite authorized work', reportIntervalMs: 60_000 }],
      ['SetBudget', { units: 30 }], ['RecordProjectDirective', { kind: 'handover', payload: { department } }]]) {
      const project = g.status('owner').find(row => row.id === projectId);
      const result = g.command('owner', { version: 1, commandId: randomUUID(), projectId, type, payload,
        ...(project ? { expectedVersion: project.version } : {}) });
      assert.equal(result.verdict, 'allow', result.reason);
    }
  }
  const delivery = new EngineeringDelivery(storage.db, g, 'owner', () => undefined, undefined, undefined, undefined, () => at);
  const lab = new IdeaExploration(storage.db, g, { now: () => at, agentFor: () => ({ kind: 'codex', bin: 'fixture' }),
    runAgent: async (_agent, prompt) => JSON.stringify(prompt.includes('独立内容审稿人')
      ? { accepted: true, reason: 'The report correctly states its uncertainty.', evidenceRefs: [] } : conclusion) });
  lab.configure('owner', { projectId: 'lab', weeklyUnits: 10 });
  const config = { now: () => at, agent: () => ({ kind: 'codex', bin: 'fixture' }),
    workspace: directory, dispatch: input => delivery.dispatch(input), exploration: lab,
    turn: async () => ({ text: '这次研究已有结论，请决定下一步。' }) };
  const restartSecretary = () => new SecretaryAgent(storage.db, g, 'owner', config);
  const secretary = restartSecretary();
  const start = requestId => lab.start('owner', { requestId, ideaId: 'idea', expectedVersion: lab.detail('owner', 'idea').version,
    projectId: 'lab', question: 'Is the smallest use case supported?', criteria: 'State the known facts and remaining uncertainty.',
    maxUnits: 2, maxAttempts: 2, deadline: at + 60_000, reviewAt: at + 30_000 });
  return { storage, g, delivery, lab, secretary, start, at, restartSecretary, advance: milliseconds => { at += milliseconds; } };
}

test('reordering flags in one Owner message preserves one normalized work intent and original receipt', async t => {
  const { secretary, storage } = await fixture(t);
  const id = secretary.say('研发部修复导出。', 'one-owner-message');
  // Invoke the same command handler served by ./perpetua; transport behavior has its own integration tests.
  secretary.toolMessage = { id, text: '研发部修复导出。', origin: 'owner' };
  const first = await secretary.invokeTool(['work', 'engineering', '--goal', '修复导出', '--new'], []);
  const replay = await secretary.invokeTool(['work', 'engineering', '--new', '--goal', '修复导出'], []);
  assert.equal(first.ok, true); assert.deepEqual(replay, first);
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM engineering_delivery').get().n, 1,
    'a new operation key must not bypass the delivery deduplication for the same parsed command');
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM secretary_tool_receipts').get().n, 1);
});

test('a new Idea version with identical report text is shown again and its approval binds the new version', async t => {
  const { lab, secretary, storage, start } = await fixture(t);
  lab.capture('owner', { ideaId: 'idea', text: 'Research the smallest use case.' });
  assert.equal(start('first-round').status, 'accepted'); await lab.tick(); await lab.tick();
  assert.equal(await secretary.speakNext(), true); await secretary.answerNext();
  const first = secretary.messages().at(-1).presented.find(item => item.kind === 'idea');
  assert.ok(first);
  assert.equal(start('second-round').status, 'accepted'); await lab.tick(); await lab.tick();
  const detail = lab.detail('owner', 'idea');
  assert.equal(detail.reports.length, 2); assert.equal(detail.reports[0].digest, detail.reports[1].digest);
  assert.equal(await secretary.speakNext(), true, 'a completed new research round is not suppressed merely because the conclusion is unchanged');
  await secretary.answerNext();
  const second = secretary.messages().at(-1).presented.find(item => item.kind === 'idea');
  assert.notEqual(second.digest, first.digest, 'the presentation identity includes the actual Idea/report version');
  assert.equal(second.payload.reportDigest, detail.latestReportDigest, 'the report hash itself stays available for the laboratory API');
  assert.equal(second.payload.ideaVersion, detail.version);
  const messageId = secretary.say('把刚展示的第二轮结论转入研发项目。', 'approve-second-round');
  secretary.toolMessage = { id: messageId, text: '把刚展示的第二轮结论转入研发项目。', origin: 'owner' };
  const spec = JSON.stringify({ action: 'convert', reason: 'Owner assigns the reviewed conclusion to the engineering project.', target: { projectId: 'engineering' } });
  const stale = await secretary.invokeTool(['idea-decide', 'idea', '--spec', spec, '--shown', first.id], []);
  assert.equal(stale.ok, false);
  const current = await secretary.invokeTool(['idea-decide', 'idea', '--spec', spec, '--shown', second.id], []);
  assert.equal(current.ok, true, current.output); assert.equal(lab.detail('owner', 'idea').state, 'converted');
  assert.equal(storage.db.prepare("SELECT count(*) AS n FROM idea_decisions WHERE action='convert'").get().n, 1);
});

test('a refreshed department proposal cannot receive the approval of the older displayed scope', async t => {
  const { secretary, storage, g, at } = await fixture(t);
  const report = (reportId, summary) => g.reportFromDepartment('owner', { reportId, projectId: 'engineering', department: 'engineering',
    factKey: 'same-proposal', causationId: 'planning-round', createdAt: at, kind: 'decision', urgency: 'now', summary, evidenceRefs: [],
    decision: { options: [{ id: 'go', label: '继续', cost: '有限额度', consequence: summary },
      { id: 'hold', label: '暂缓', cost: '无', consequence: '等待' }], recommendedOptionId: 'go', expiresAt: at + 60_000, safeDefault: 'defer' } });
  assert.equal(report('version-one', '第一版：只准备一个验证原型。').status, 'recorded');
  await secretary.speakNext(); await secretary.answerNext();
  assert.equal(secretary.messages().at(-1).presented[0].subjectId, 'version-one');
  assert.equal(report('version-two', '第二版：改成三个原型，范围已变化。').status, 'recorded');
  const id = secretary.say('通过', 'approve-old-plan'); secretary.toolMessage = { id, text: '通过', origin: 'owner' };
  const result = await secretary.invokeTool(['choose', 'version-two', 'go'], []);
  assert.equal(result.ok, false, 'refreshing context does not substitute a new proposal for the actual question Owner answered');
  assert.equal(storage.db.prepare("SELECT count(*) AS n FROM project_directives WHERE source_report_id='version-two'").get().n, 0);
});

test('a crash after bounded dispatch commits preserves the first absolute deadline when the secretary recovers', async t => {
  const { secretary, storage, restartSecretary, advance } = await fixture(t);
  const id = secretary.say('研发部用有限次数修复导出。', 'bounded-owner-message');
  const message = { id, text: '研发部用有限次数修复导出。', origin: 'owner' }; secretary.toolMessage = message;
  const args = ['work', 'engineering', '--goal', '修复导出', '--new', '--check', 'export.test.mjs', '--max-attempts', '2', '--hours', '1'];
  const first = await secretary.invokeTool(args, []); assert.equal(first.ok, true, first.output);
  const original = storage.db.prepare('SELECT request_digest,goal FROM engineering_delivery').get();
  // The downstream transaction has committed, but the process died before persisting the tool's final receipt.
  storage.db.prepare("UPDATE secretary_tool_receipts SET state='started',response=NULL,completed_at=NULL WHERE message_id=?").run(id);
  advance(1000); const restarted = restartSecretary(); restarted.toolMessage = message;
  const replay = await restarted.invokeTool(args, []);
  assert.equal(replay.ok, true, 'recovery should return the already accepted work instead of operation_payload_conflict: ' + replay.output);
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM engineering_delivery').get().n, 1);
  const recovered = storage.db.prepare('SELECT request_digest,goal FROM engineering_delivery').get();
  assert.equal(recovered.request_digest, original.request_digest);
  assert.equal(JSON.parse(recovered.goal).continuation.expiresAt, JSON.parse(original.goal).continuation.expiresAt,
    'a restart never extends the original finite authorization');
});

test('agent working notes are never shown as the secretary speaking', () => {
  assert.equal(workingNotes('Now the time is 2026-12-04T13:42 (Friday). The event says 早报 with 1 report. Let me check context/decisions.md fresh — maybe still there, and check ./perpetua for status.'), true);
  assert.equal(workingNotes('今天共 2 件事要你定：公众号选题和 AlphaAgents 的方向。我建议先定选题，Let me know 也行。'), false);
  assert.equal(workingNotes('写好了，文章在 drafts/2026-12-03-topic-3，final.md 12K，需要你看一眼。'), false);
  assert.equal(workingNotes('OK'), false);
});

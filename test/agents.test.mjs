import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentRoster, claudeResetLabel, desktopModelEntries, dshCredentialsPatch, dshPatch, dshHeadlessArgs, dshText, locateAgent, userInstalledAgents, parseClaudeUsage, parseCodexUsage } from '../dist/core/agents.js';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { Operations } from '../dist/business/editorial/operations.js';
import { Storage } from '../dist/core/storage.js';

const claudeUsage = `You are currently using your subscription to power your Claude Code usage

Current session: 33% used · resets Dec 3 at 12:10am (Asia/Shanghai)
Current week (all models): 28% used · resets Dec 8 at 6am (Asia/Shanghai)
Current week (Sonnet only): 4% used · resets Dec 8 at 6pm (Asia/Shanghai)

What's contributing to your usage?`;

test('Claude subscription usage text becomes 5-hour and weekly windows', () => {
  assert.deepEqual(parseClaudeUsage(claudeUsage, 1), { observedAt: 1, windows: [
    { label: '5 小时', usedPercent: 33, resetsAt: '12月3日 00:10' },
    { label: '本周', usedPercent: 28, resetsAt: '12月8日 06:00' },
    { label: '本周 · Sonnet only', usedPercent: 4, resetsAt: '12月8日 18:00' },
  ] });
  assert.equal(parseClaudeUsage('You are using an API key.', 1), undefined);
  assert.equal(claudeResetLabel('3pm (Asia/Shanghai)'), '今天 15:00');
});

test('Codex rate limits keep their window lengths and say when the account cannot run', () => {
  const quota = parseCodexUsage({ ordinaryUsageAllowed: false, rateLimits: {
    primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1796223457 },
    secondary: { usedPercent: 31, windowDurationMins: 10080, resetsAt: 1796792054 },
    rateLimitReachedType: 'workspace_member_credits_depleted',
  } }, 2);
  assert.deepEqual(quota.windows.map(window => [window.label, window.usedPercent]), [['5 小时', 100], ['本周', 31]]);
  assert.equal(quota.blocked, '工作区额度用完');
  assert.match(quota.windows[0].resetsAt, /^\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/);
  assert.equal(parseCodexUsage({ rateLimits: { primary: { usedPercent: 5, windowDurationMins: 300 } } }, 2).blocked, undefined);
  assert.equal(parseCodexUsage({}, 2), undefined);
});

test('DSH headless runs with the desktop credentials re-enabled and returns its final text', () => {
  assert.deepEqual(dshHeadlessArgs('/tmp/p.yml'), ['--profile', 'headless', '--patch', '/tmp/p.yml', '--json',
    '--permission-mode', 'workspace-write', '--approval-policy', 'never', '-']);
  assert.deepEqual(dshHeadlessArgs('/tmp/p.yml', 'session-1').slice(-3), ['--session-id', 'session-1', '-']);
  assert.equal(dshHeadlessArgs('/tmp/p.yml', undefined, 'read-only')[6], 'read-only');
  assert.match(dshCredentialsPatch, /id: credentials\n.*dsh-credentials-local.*\n\s+disabled: false/);
  const events = ['{"type":"session","sessionId":"session-1"}', '{"type":"text","text":"部分"}',
    '{"type":"final","sessionId":"session-1","reason":{"kind":"completed"},"text":"收到"}'].join('\n');
  assert.equal(dshText(events), '收到');
  assert.equal(dshText('{"type":"final","reason":{"kind":"error","error":{"code":"MISSING_CREDENTIAL"}},"text":""}'), undefined);
  assert.equal(dshText('not json'), undefined);
});

test('agent CLIs are found on PATH, and an explicit path must exist', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'perpetua-agents-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = join(directory, 'codex');
  await writeFile(bin, '#!/bin/sh\n');
  await chmod(bin, 0o755);
  assert.match(locateAgent(undefined, 'codex', '/nowhere:' + directory), /codex$/);
  assert.equal(locateAgent(undefined, 'claude', directory, []), undefined);
  assert.equal(locateAgent(undefined, 'dsh', '/nowhere', ['/missing/dsh', bin]), locateAgent(bin, 'dsh'),
    'a CLI inside an installed app bundle is found when PATH has none');
  const home = join(directory, 'home'), native = join(home, '.local/bin/claude');
  await mkdir(join(home, '.local/bin'), { recursive: true }); await writeFile(native, '#!/bin/sh\n'); await chmod(native, 0o755);
  assert.equal(locateAgent(undefined, 'claude', '/usr/bin:/bin', userInstalledAgents('claude', home)), locateAgent(native, 'claude'),
    'an app launched with the system PATH still finds the native Claude Code install');
  assert.ok(userInstalledAgents('codex', home).includes('/opt/homebrew/bin/codex'));
  assert.throws(() => locateAgent('relative/codex', 'codex'), /absolute/);
  assert.throws(() => locateAgent(join(directory, 'missing'), 'codex'));
});

async function setup(t, bins = { claude: '/fixture/claude', codex: '/fixture/codex' }) {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const reads = [];
  const roster = new AgentRoster(storage.db, 'owner', { bins, readQuota: async agent => {
    reads.push(agent.kind);
    return { observedAt: 5, windows: [{ label: '5 小时', usedPercent: agent.kind === 'claude' ? 10 : 90, resetsAt: null }] };
  } });
  return { storage, roster, reads };
}

test('each department step keeps its own agent, with defaults and only supported choices', async t => {
  const { roster } = await setup(t);
  assert.equal(roster.chosen('operations.topics'), 'claude');
  assert.equal(roster.chosen('operations.writer'), 'claude');
  assert.equal(roster.chosen('operations.reviewer'), 'codex');
  assert.equal(roster.chosen('engineering'), 'codex');
  assert.equal(roster.chosen('secretary'), 'dsh');
  assert.equal(roster.assign({ role: 'operations.topics', agent: 'codex' }), true);
  assert.equal(roster.assign({ role: 'operations.writer', agent: 'dsh' }), true);
  assert.equal(roster.assign({ role: 'operations.writer', agent: null }), true);
  assert.equal(roster.assign({ role: 'operations.topics', agent: 'dsh' }), true);
  assert.equal(roster.agentFor('operations.topics'), undefined, 'DSH is not installed in this fixture');
  assert.equal(roster.assign({ role: 'operations.topics', agent: 'codex' }), true);
  assert.equal(roster.assign({ role: 'secretary', agent: 'claude' }), true);
  assert.deepEqual(roster.agentFor('secretary'), { kind: 'claude', bin: '/fixture/claude' });
  assert.equal(roster.assign({ role: 'secretary', agent: 'dsh' }), true);
  assert.deepEqual(roster.agentFor('operations.topics'), { kind: 'codex', bin: '/fixture/codex' });
  assert.equal(roster.chosen('operations.writer'), 'claude');
  assert.equal(roster.agentFor('secretary'), undefined, 'DSH is not installed here');
  assert.throws(() => roster.assign({ role: 'nobody', agent: 'claude' }));
  assert.equal(roster.assign({ role: 'operations.topics', agent: null }), true);
  assert.equal(roster.chosen('operations.topics'), 'claude');

  const fromEnvironment = new AgentRoster((await setup(t)).storage.db, 'owner', { bins: {},
    defaults: { 'operations.topics': 'codex', 'operations.writer': 'dsh' } });
  assert.equal(fromEnvironment.chosen('operations.topics'), 'codex');
  assert.equal(fromEnvironment.chosen('operations.writer'), 'dsh');
  assert.equal(fromEnvironment.chosen('engineering'), 'codex');
});

test('quota is read in the background, cached, and never for DSH', async t => {
  const { roster, reads } = await setup(t, { claude: '/fixture/claude', codex: '/fixture/codex', dsh: '/fixture/dsh' });
  const first = roster.overview();
  assert.equal(first.agents.find(agent => agent.kind === 'claude').quota, null);
  await roster.refreshQuotas();
  const second = roster.overview();
  assert.deepEqual(second.agents.map(agent => [agent.kind, agent.available, agent.quota?.windows[0].usedPercent ?? null, agent.quotaSupported]),
    [['claude', true, 10, true], ['codex', true, 90, true], ['dsh', true, null, false]]);
  assert.deepEqual(reads.sort(), ['claude', 'codex']);
  await roster.refreshQuotas(true);
  assert.equal(reads.length, 4);
  assert.deepEqual(second.roles.map(role => [role.role, role.agent, role.wired]), [
    ['secretary', 'dsh', true], ['operations.topics', 'claude', true], ['operations.writer', 'claude', true],
    ['operations.reviewer', 'codex', true],
    ['engineering', 'codex', true], ['lab', 'claude', true]]);
});

test('the operations department runs whichever agent the Owner picked for each step', async t => {
  const { storage, roster } = await setup(t);
  const root = await mkdtemp(join(tmpdir(), 'perpetua-agents-ops-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const clock = { value: Date.parse('2026-11-26T00:30:00Z') };
  const kernel = new Governance(storage, { now: () => clock.value });
  let serial = 0;
  const command = (type, payload) => {
    const current = kernel.status('owner').find(project => project.id === 'wechat');
    return kernel.command('owner', { version: 1, commandId: 'agents-' + ++serial, type, projectId: 'wechat',
      ...(current ? { expectedVersion: current.version } : {}), payload });
  };
  assert.equal(command('CreateProject', { title: '公众号', workspace: root }).verdict, 'allow');
  assert.equal(command('ConfigureOwnerAttention', { intervalMs: 60_000, timeZone: 'Asia/Shanghai', dailyLimit: 3,
    maxDecisionsPerDigest: 5 }).verdict, 'allow');
  const used = [];
  const operations = new Operations(storage.db, kernel, 'owner', { agentFor: step => roster.agentFor(step), now: () => clock.value,
    runAgent: async (agent, prompt) => {
      used.push(['topics', agent.kind]);
      const ref = /"ref":"(s\d+)"/.exec(prompt)[1];
      return JSON.stringify({ topics: [{ title: '甲', angle: '甲角度', basis: [ref] }, { title: '乙', angle: '乙角度', basis: [ref] }] });
    },
    runWriter: async (agent, directory) => {
      used.push(['writer', agent.kind]);
      await writeFile(join(directory, 'final.md'), '# 稿件');
      return '{"title":"成稿"}';
    } });
  operations.pushSignals({ signals: [{ source: 'x', externalId: '1', action: 'repost', url: 'https://x.com/a/status/1',
    occurredAt: Date.parse('2026-11-25T01:00:00Z') }] });
  roster.assign({ role: 'operations.topics', agent: 'codex' });
  const round = await operations.topicRound('wechat');
  assert.match(round.report.summary ?? kernel.departmentReports('owner', 0).at(-1).summary, /Codex/);
  assert.deepEqual(operations.overview().topicAgent, 'codex');
  assert.equal(command('RecordProjectDirective', { kind: 'choose', sourceReportId: round.report.reportId, payload: { optionId: 'topic-2' } }).verdict, 'allow');
  assert.equal(await operations.writeChosenDrafts(), true);
  assert.deepEqual(used, [['topics', 'codex'], ['writer', 'claude']]);

  const withDsh = new AgentRoster(storage.db, 'owner', { bins: { claude: '/fixture/claude', dsh: '/fixture/dsh' } });
  withDsh.assign({ role: 'operations.topics', agent: 'dsh' });
  operations.pushSignals({ signals: [{ source: 'x', externalId: '2', action: 'repost', url: 'https://x.com/a/status/2',
    occurredAt: clock.value }] });
  const viaDsh = new Operations(storage.db, kernel, 'owner', { agentFor: step => withDsh.agentFor(step), now: () => clock.value,
    runAgent: async (agent, prompt) => {
      used.push(['topics', agent.kind]);
      const ref = /"ref":"(s\d+)"/.exec(prompt)[1];
      return JSON.stringify({ topics: [{ title: '丙', angle: '丙角度', basis: [ref] }, { title: '丁', angle: '丁角度', basis: [ref] }] });
    } });
  const dshRound = await viaDsh.topicRound('wechat');
  assert.equal(dshRound.status, 'recorded');
  assert.match(kernel.departmentReports('owner', 0).at(-1).summary, /方宁（DSH） 读了/);
  assert.deepEqual(used.at(-1), ['topics', 'dsh']);
  withDsh.assign({ role: 'operations.topics', agent: 'codex' });

  const missing = new AgentRoster(storage.db, 'owner', { bins: { claude: '/fixture/claude' } });
  const offline = new Operations(storage.db, kernel, 'owner', { agentFor: step => missing.agentFor(step) });
  assert.equal((await offline.topicRound('wechat')).status, 'unavailable', 'Codex was chosen but is not installed');
});

test('agent settings are read and changed over the control API', async t => {
  const { storage, roster } = await setup(t);
  const kernel = new Governance(storage);
  const server = controlServer(kernel, { ownerId: 'owner', token: 'loopback-agents', agents: roster });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/v1';
  const headers = { Authorization: 'Bearer loopback-agents', 'Content-Type': 'application/json' };
  const post = (path, value) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(value) });
  assert.equal((await fetch(base + '/agents')).status, 401);
  const overview = await (await fetch(base + '/agents', { headers })).json();
  assert.equal(overview.roles.find(role => role.role === 'engineering').agent, 'codex');
  const changed = await (await post('/agents/assignments', { role: 'engineering', agent: 'claude' })).json();
  assert.equal(changed.roles.find(role => role.role === 'engineering').agent, 'claude');
  assert.equal((await post('/agents/assignments', { role: 'secretary', agent: 'gpt' })).status, 400);
  assert.deepEqual(overview.callLimits.map(item => [item.department, item.dailyLimit, item.usedToday]),
    [['secretary', null, 0], ['engineering', null, 0], ['operations', null, 0], ['lab', null, 0], ['business', null, 0]], 'no call is capped until the Owner sets a limit');
  const limited = await (await post('/agents/call-limits', { department: 'secretary', dailyLimit: 20 })).json();
  assert.equal(limited.callLimits.find(item => item.department === 'secretary').dailyLimit, 20);
  const labLimited = await (await post('/agents/call-limits', { department: 'lab', dailyLimit: 0 })).json();
  assert.equal(labLimited.callLimits.find(item => item.department === 'lab').dailyLimit, 0);
  assert.equal(labLimited.callLimits.find(item => item.department === 'secretary').dailyLimit, 20, 'the laboratory has its own independent daily limit');
  const cleared = await (await post('/agents/call-limits', { department: 'secretary', dailyLimit: null })).json();
  assert.equal(cleared.callLimits.find(item => item.department === 'secretary').dailyLimit, null);
  assert.equal((await post('/agents/call-limits', { department: 'finance', dailyLimit: 1 })).status, 400);
  assert.equal((await post('/agents/call-limits', { department: 'secretary', dailyLimit: -1 })).status, 400);
  assert.equal((await post('/agents/assignments', { role: 'engineering', agent: 'gpt' })).status, 400);
  const refreshed = await (await post('/agents/quota-refresh', {})).json();
  assert.equal(refreshed.agents.find(agent => agent.kind === 'codex').quota.windows[0].usedPercent, 90);

  const bare = controlServer(kernel, { ownerId: 'owner', token: 'loopback-agents' });
  bare.listen(0, '127.0.0.1');
  await once(bare, 'listening');
  t.after(() => bare.close());
  const response = await fetch('http://127.0.0.1:' + bare.address().port + '/v1/agents', { headers });
  assert.deepEqual([response.status, (await response.json()).error], [404, 'agents_unavailable']);
});

test('headless DSH runs use the providers and default model picked in the desktop app', async t => {
  const providers = `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      gateway:
        api: openai-completions
        baseURL: http://127.0.0.1:3425/v1
`;
  const model = provider => `- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: ${provider}
    model: local-model
`;
  const ui = `- id: ui-chat
  config:
    transcriptView: standard
`;
  assert.equal(desktopModelEntries(ui + providers + model('gateway')), providers + model('gateway'));
  assert.equal(desktopModelEntries(providers + model('deepseek-official')), providers + model('deepseek-official'));
  assert.equal(desktopModelEntries(providers + model('deepseek-account')), providers, 'a provider the headless run cannot define is left out');
  assert.equal(desktopModelEntries(''), '');
  const home = await mkdtemp(join(tmpdir(), 'perpetua-dsh-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  assert.equal(dshPatch(home), dshCredentialsPatch, 'without the desktop app the patch only enables stored credentials');
  await mkdir(join(home, 'profiles', 'desktop'), { recursive: true });
  await writeFile(join(home, 'profiles', 'desktop', 'cordis.patch.yml'), '# comment\n' + ui + providers + model('gateway'));
  assert.equal(dshPatch(home), dshCredentialsPatch + providers + model('gateway'));
});

test('a stand-in tool counts as usable only with an unexhausted quota reading on record', async t => {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  let used = 99;
  const roster = new AgentRoster(storage.db, 'owner', { bins: { codex: '/fixture/codex', claude: '/fixture/claude', dsh: '/fixture/dsh' },
    readQuota: async () => ({ observedAt: Date.now(), windows: [{ label: '5 小时', usedPercent: used, resetsAt: null }] }) });
  assert.equal(roster.looksUsable('dsh'), true, 'DSH has no quota API');
  assert.equal(roster.looksUsable('codex'), false, 'no reading yet is not evidence of quota');
  await roster.refreshQuotas(true, ['codex']);
  assert.equal(roster.looksUsable('codex'), false, 'an exhausted reading keeps Codex out of stand-in duty');
  used = 10;
  await roster.refreshQuotas(true, ['codex']);
  assert.equal(roster.looksUsable('codex'), true);
});

test('API Codex admits calls without subscription probes and leaves Claude guarded', async t => {
  const { storage } = await setup(t);
  const probes = [];
  const roster = new AgentRoster(storage.db, 'owner', { bins: { codex: '/api', claude: '/claude' },
    codexApi: true, readQuota: async agent => { probes.push(agent.kind); } });
  await roster.refreshQuotas(true);
  await roster.checkQuota('codex');
  assert.equal(roster.looksUsable('codex'), true);
  assert.equal(roster.overview().agents.find(a => a.kind === 'codex').quotaSupported, false);
  await assert.rejects(roster.checkQuota('claude'));
  assert.deepEqual(probes, ['claude']);
});

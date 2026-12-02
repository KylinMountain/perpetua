import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { SecretaryAgent } from '../dist/core/secretary-agent.js';
import { Storage } from '../dist/core/storage.js';

const at = iso => Date.parse(iso);
const day = 86_400_000;

async function setup(t, options = {}) {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const clock = { value: at('2026-12-02T23:00:00Z') }; // 07:00 in Shanghai
  const now = () => clock.value;
  const kernel = new Governance(storage, { now });
  let serial = 0;
  const command = (type, payload, projectId) => {
    const current = kernel.status('owner').find(project => project.id === projectId);
    return kernel.command('owner', { version: 1, commandId: 'setup-' + ++serial, type, projectId,
      ...(current ? { expectedVersion: current.version } : {}), payload });
  };
  for (const [id, state] of [['alpha', 'active'], ['beta', 'paused'], ['gamma', 'draft']]) {
    assert.equal(command('CreateProject', { title: id.toUpperCase(), workspace: '/work/' + id }, id).verdict, 'allow');
    storage.db.prepare('UPDATE projects SET state=? WHERE id=?').run(state, id);
  }
  assert.equal(command('ConfigureOwnerAttention', { intervalMs: 60_000, timeZone: 'Asia/Shanghai', dailyLimit: 3,
    maxDecisionsPerDigest: 5 }, 'alpha').verdict, 'allow');
  const report = (projectId, fields) => kernel.reportFromDepartment('owner', { reportId: 'r-' + ++serial, department: 'operations',
    projectId, createdAt: clock.value, causationId: 'c', factKey: 'f-' + serial, evidenceRefs: [projectId], ...fields });
  const prompts = [];
  const replies = [];
  const notices = [];
  let agent = options.agent === undefined ? { kind: 'dsh', bin: '/bin/dsh' } : options.agent;
  const secretary = new SecretaryAgent(storage.db, kernel, 'owner', { now, agent: () => agent,
    run: async (_agent, prompt) => { prompts.push(prompt); return replies.shift(); },
    notify: async (title, body) => { notices.push([title, body]); } });
  return { storage, kernel, secretary, clock, report, prompts, replies, notices, setAgent: value => { agent = value; } };
}

const decision = (expiresAt) => ({ options: [
  { id: 'publish', label: '推送', cost: '无', consequence: '进草稿箱' },
  { id: 'hold', label: '先不发', cost: '无', consequence: '留着' },
], recommendedOptionId: 'publish', expiresAt, safeDefault: 'defer' });

test('the secretary turns plain words into actions the Owner confirms one by one', async t => {
  const { storage, kernel, secretary, clock, report, prompts, replies } = await setup(t);
  assert.equal(report('gamma', { kind: 'decision', urgency: 'digest', summary: '《DSH》写好了，要推送吗？',
    decision: decision(clock.value + day) }).status, 'recorded');
  const reportId = kernel.departmentReports('owner', 0)[0].reportId;
  assert.equal(secretary.say('   '), undefined);
  const id = secretary.say('alpha 先停一周，beta 接着做，DSH 那篇推了吧，另外记个想法：做个读书笔记工具');
  assert.equal(secretary.messages()[0].state, 'thinking');
  replies.push('好的，下面这几件事你点一下确认：\n' + JSON.stringify({ reply: '好的，这几件你确认一下。', actions: [
    { type: 'pause', projectId: 'alpha', days: 7 }, { type: 'resume', projectId: 'beta' },
    { type: 'choose', reportId, optionId: 'publish' }, { type: 'idea', text: '做个读书笔记工具' },
    { type: 'stop', projectId: 'made-up' }, { type: 'choose', reportId, optionId: 'nope' }, { type: 'launch', projectId: 'alpha' },
  ] }));
  assert.equal(await secretary.answerNext(), true);
  assert.equal(await secretary.answerNext(), false);
  assert.match(prompts[0], /alpha ｜ ALPHA ｜ 推进中 ｜ 研发部/);
  assert.match(prompts[0], /beta ｜ BETA ｜ 暂停/);
  assert.match(prompts[0], new RegExp(reportId + ' ｜ GAMMA ｜ 《DSH》写好了，要推送吗？ ｜ publish=推送，hold=先不发'));
  assert.match(prompts[0], /Owner 说：alpha 先停一周/);
  const message = secretary.messages()[0];
  assert.equal(message.state, 'answered');
  assert.equal(message.reply, '好的，这几件你确认一下。');
  assert.deepEqual(message.actions.map(action => action.label), ['暂停「ALPHA」 7 天', '恢复「BETA」', '「GAMMA」选「推送」', '记下想法：做个读书笔记工具'],
    'actions with made-up ids or unknown types are dropped');

  const decide = (index, confirm) => secretary.decide({ messageId: id, index, confirm });
  assert.equal(decide(0, true).actions[0].status, 'done');
  const state = projectId => storage.db.prepare('SELECT p.state,d.pause_until FROM projects p LEFT JOIN project_department d ON d.project_id=p.id WHERE p.id=?').get(projectId);
  assert.deepEqual({ ...state('alpha') }, { state: 'paused', pause_until: clock.value + 7 * day });
  assert.equal(decide(1, true).actions[1].status, 'done');
  assert.equal(state('beta').state, 'active');
  assert.equal(decide(2, true).actions[2].status, 'done');
  assert.equal(kernel.departmentReports('owner', 0)[0].state, 'answered');
  assert.equal(decide(3, false).actions[3].status, 'dismissed');
  assert.equal(kernel.ideas('owner').length, 0);
  assert.equal(decide(0, true), undefined, 'an action is decided once');
  assert.equal(decide(9, true), undefined);

  secretary.say('gamma 停一下');
  replies.push(JSON.stringify({ reply: '好。', actions: [{ type: 'pause', projectId: 'gamma' }, { type: 'idea', text: '读书笔记' }] }));
  await secretary.answerNext();
  assert.match(prompts[1], /最近的对话：\nOwner：alpha 先停一周.*\n你：好的，这几件你确认一下。/);
  const second = secretary.messages().at(-1);
  const denied = secretary.decide({ messageId: second.id, index: 0, confirm: true }).actions[0];
  assert.deepEqual([denied.status, denied.reason], ['denied', '项目还在安静状态，没有在推进']);
  assert.equal(secretary.decide({ messageId: second.id, index: 1, confirm: true }).actions[1].status, 'done');
  assert.deepEqual(kernel.ideas('owner').map(idea => idea.text), ['读书笔记']);
});

test('the secretary says why it could not answer', async t => {
  const { secretary, replies, setAgent } = await setup(t, { agent: null });
  secretary.say('在吗');
  await secretary.answerNext();
  assert.deepEqual([secretary.messages()[0].state, secretary.messages()[0].reply], ['failed', '秘书还没接上 agent：去设置里给秘书选一个本机能用的 agent。']);
  setAgent({ kind: 'dsh', bin: '/bin/dsh' });
  secretary.say('在吗');
  await secretary.answerNext();
  assert.match(secretary.messages()[1].reply, /没有回应/);
  secretary.say('在吗');
  replies.push('我在，有什么事？');
  await secretary.answerNext();
  assert.deepEqual([secretary.messages()[2].state, secretary.messages()[2].reply], ['failed', '我在，有什么事？']);
});

test('briefs get a written paragraph and urgent items become notifications', async t => {
  const { kernel, secretary, clock, report, prompts, replies, notices } = await setup(t);
  assert.equal(await secretary.notifyNext(), false, 'the first run only marks where notifications start');
  report('gamma', { kind: 'result', urgency: 'digest', summary: '选题会出了 3 个题。' });
  report('gamma', { kind: 'decision', urgency: 'digest', summary: '《DSH》写好了，要推送吗？', decision: decision(clock.value + day) });
  clock.value += 95 * 60_000; // 08:35
  assert.equal(kernel.produceDueSecretary(), true);
  const brief = kernel.secretaryFeed('owner', 0).entries.find(entry => entry.kind === 'morning');
  assert.equal(await secretary.notifyNext(), false, 'a brief waits for its paragraph');
  replies.push('  早上好。DSH 那篇写好了等你点头推送；选题会出了三个题。  ');
  assert.equal(await secretary.writeBrief(), true);
  assert.equal(await secretary.writeBrief(), false);
  assert.match(prompts[0], /写成一段给他的早报/);
  assert.match(prompts[0], /\[运营部·GAMMA\] 《DSH》写好了，要推送吗？（等他定：推送 \/ 先不发）/);
  assert.deepEqual([...secretary.notes([brief.sequence])], [[brief.sequence, '早上好。DSH 那篇写好了等你点头推送；选题会出了三个题。']]);
  assert.equal(await secretary.notifyNext(), true);
  assert.deepEqual(notices, [['秘书早报', '早上好。DSH 那篇写好了等你点头推送；选题会出了三个题。']]);

  report('alpha', { kind: 'risk', urgency: 'now', summary: '发布主机连不上了。' });
  assert.equal(await secretary.notifyNext(), true);
  assert.equal(await secretary.notifyNext(), false);
  assert.deepEqual(notices[1], ['运营部有急事', '发布主机连不上了。']);
});

test('a brief is still announced with counts when the agent writes nothing', async t => {
  const { kernel, secretary, clock, report, notices } = await setup(t);
  await secretary.notifyNext();
  report('gamma', { kind: 'decision', urgency: 'digest', summary: '要推送吗？', decision: decision(clock.value + day) });
  clock.value += 95 * 60_000;
  kernel.produceDueSecretary();
  assert.equal(await secretary.writeBrief(), true);
  assert.equal(await secretary.notifyNext(), true);
  assert.deepEqual(notices, [['秘书早报', '1 件事，1 件要你定。']]);
});

test('the secretary is reached over the control API', async t => {
  const { storage, kernel, secretary, replies, clock, report } = await setup(t);
  const server = controlServer(kernel, { ownerId: 'owner', token: 'loopback-secretary', secretary, now: () => clock.value });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/v1';
  const headers = { Authorization: 'Bearer loopback-secretary', 'Content-Type': 'application/json' };
  const post = (path, value) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(value) });
  assert.equal((await post('/secretary/messages', { text: ' ' })).status, 400);
  const { id } = await (await post('/secretary/messages', { text: 'alpha 停了吧' })).json();
  replies.push(JSON.stringify({ reply: '好。', actions: [{ type: 'stop', projectId: 'alpha' }] }));
  await secretary.answerNext();
  const listed = await (await fetch(base + '/secretary/messages', { headers })).json();
  assert.deepEqual(listed.messages.map(message => [message.text, message.state, message.actions[0].label]), [['alpha 停了吧', 'answered', '不再推进「ALPHA」']]);
  const done = await (await post('/secretary/actions', { messageId: id, index: 0, confirm: true })).json();
  assert.equal(done.message.actions[0].status, 'done');
  assert.equal((await post('/secretary/actions', { messageId: id, index: 0, confirm: true })).status, 409);
  assert.ok(storage.db.prepare("SELECT stopped_at FROM project_department WHERE project_id='alpha'").get().stopped_at);

  report('gamma', { kind: 'result', urgency: 'digest', summary: '选题会出了 3 个题。' });
  clock.value += 95 * 60_000;
  kernel.produceDueSecretary();
  replies.push('选题会出了三个题。');
  await secretary.writeBrief();
  const feed = await (await fetch(base + '/secretary/feed?recent=1', { headers })).json();
  assert.equal(feed.entries.find(entry => entry.kind === 'morning').note, '选题会出了三个题。');
});

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { Storage } from '../dist/core/storage.js';
import { agentText, knowLeafRef, parseTopics, readKnowLeafDay, topicRound } from '../dist/core/wechat-topics.js';

async function knowLeaf(t) {
  const root = await mkdtemp(join(tmpdir(), 'perpetua-knowleaf-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'inbox.sqlite');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE entries(key TEXT PRIMARY KEY,title TEXT,summary TEXT,category TEXT);
    CREATE TABLE signals(fact TEXT PRIMARY KEY,key TEXT,body TEXT,confirmed TEXT);`);
  const signal = db.prepare('INSERT INTO signals VALUES (?,?,?,NULL)');
  const add = (fact, captured, extra = {}) => signal.run(fact, 'x:' + fact, JSON.stringify({
    source: 'x', action: 'repost', url: `https://x.com/a/status/${fact}`, title: `X 帖子 ${fact}`, captured, ...extra }));
  add('1', '2026-11-25T07:10:00.000Z');
  add('2', '2026-11-25T16:30:00.000Z');
  add('3', '2026-11-24T20:00:00.000Z', { action_at: '2026-11-25T01:00:00.000Z' });
  add('4', 'not a date');
  db.prepare("INSERT INTO signals VALUES ('5','x:5','not json',NULL)").run();
  db.prepare("INSERT INTO entries VALUES ('x:1','Agent 基础设施','合并量暴涨','ai')").run();
  db.close();
  return path;
}

const reply = refs => JSON.stringify({ topics: [
  { title: '选题一', angle: '角度一', basis: [refs[0], 'invented-ref'] },
  { title: '选题二', angle: '角度二', basis: [refs[1]] },
  { title: '选题三', angle: '角度三', basis: refs },
], unread: [refs[1], 'invented-ref'] });

test('KnowLeaf days follow the Owner time zone and keep only parseable signals', async t => {
  const path = await knowLeaf(t);
  const day = readKnowLeafDay(path, '2026-11-25', 'Asia/Shanghai');
  assert.deepEqual(day.map(item => item.url.split('/').at(-1)), ['1', '3']);
  assert.equal(day[0].ref, knowLeafRef('1'));
  assert.deepEqual([day[0].title, day[0].summary], ['Agent 基础设施', '合并量暴涨']);
  assert.equal(day[1].actionAt, '2026-11-25T01:00:00.000Z');
  assert.deepEqual(readKnowLeafDay(path, '2026-11-25', 'UTC').map(item => item.url.split('/').at(-1)), ['1', '2', '3']);
  assert.throws(() => readKnowLeafDay(path, '2026/11/25', 'UTC'), /invalid_day/);
});

test('topic replies must cite known records, and agent output is read from either CLI format', async t => {
  const items = readKnowLeafDay(await knowLeaf(t), '2026-11-25', 'UTC');
  const refs = items.map(item => item.ref);
  const parsed = parseTopics('好的：\n' + reply(refs) + '\n完成', items);
  assert.deepEqual(parsed.topics[0].basis, [refs[0]]);
  assert.deepEqual(parsed.unread, [refs[1]]);
  assert.equal(parseTopics(JSON.stringify({ topics: [{ title: 'a', angle: 'b', basis: ['invented'] },
    { title: 'c', angle: 'd', basis: [refs[0]] }] }), items), undefined);
  assert.equal(parseTopics('no json here', items), undefined);
  assert.equal(agentText({ kind: 'claude' }, JSON.stringify({ is_error: false, result: 'text' })), 'text');
  assert.equal(agentText({ kind: 'claude' }, JSON.stringify({ is_error: true, result: 'text' })), undefined);
  const codex = [{ type: 'item.completed', item: { type: 'agent_message', text: 'first' } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'last' } }].map(line => JSON.stringify(line)).join('\n');
  assert.equal(agentText({ kind: 'codex' }, codex), 'last');
});

test('a topic round becomes one operations decision report that the secretary can deliver', async t => {
  const knowleaf = await knowLeaf(t);
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const kernel = new Governance(storage, { now: () => Date.parse('2026-11-26T00:00:00Z') });
  assert.equal(kernel.command('owner', { version: 1, commandId: 'create-wechat', type: 'CreateProject', projectId: 'wechat',
    payload: { title: '公众号', workspace: '/fixture' } }).verdict, 'allow');
  let prompt;
  const run = async (_agent, text) => {
    prompt = text;
    const refs = [...new Set(text.match(/knowleaf-[0-9a-f]{16}/g))];
    return reply([refs[0], refs.at(-1)]);
  };
  const config = { knowleaf, agent: { kind: 'claude', bin: '/fixture/claude' }, run };
  assert.deepEqual(await topicRound(config, 'wechat', '2026-11-20', 'UTC', 1), { status: 'empty', day: '2026-11-20' });
  const unparsed = await topicRound({ ...config, run: async () => 'nothing useful' }, 'wechat', '2026-11-25', 'UTC', 1);
  assert.deepEqual(unparsed, { status: 'unparsed', day: '2026-11-25', items: 3 });

  const server = controlServer(kernel, { ownerId: 'owner', token: 'loopback-topics', topics: config,
    now: () => Date.parse('2026-11-26T00:00:00Z') });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/v1';
  const headers = { Authorization: 'Bearer loopback-topics', 'Content-Type': 'application/json' };
  const day = await (await fetch(base + '/knowleaf/day?day=2026-11-25', { headers })).json();
  assert.equal(day.items.length, readKnowLeafDay(knowleaf, '2026-11-25', day.timeZone).length);
  const round = await fetch(base + '/operations/wechat-topics', { method: 'POST', headers,
    body: JSON.stringify({ projectId: 'wechat', day: '2026-11-25' }) });
  const result = await round.json();
  assert.equal(round.status, 200, JSON.stringify(result));
  assert.equal(result.status, 'recorded');
  assert.match(prompt, /2026-11-25/);
  assert.match(prompt, /不得编造/);
  const [report] = kernel.departmentReports('owner', 0);
  assert.deepEqual([report.department, report.kind, report.factKey, report.state], ['operations', 'decision', 'wechat-topics-2026-11-25', 'open']);
  assert.deepEqual(report.decision.options.map(option => option.label), ['选题一', '选题二', '选题三']);
  assert.match(report.summary, new RegExp(day.items.length + ' 条'));
  assert.equal(kernel.secretaryFeed('owner', 0).pendingCount, 1);
  const missing = await fetch(base + '/operations/wechat-topics', { method: 'POST', headers,
    body: JSON.stringify({ projectId: 'unknown', day: '2026-11-25' }) });
  assert.equal(missing.status, 409);
  const bad = await fetch(base + '/operations/wechat-topics', { method: 'POST', headers,
    body: JSON.stringify({ projectId: 'wechat', day: 'yesterday' }) });
  assert.equal(bad.status, 400);
});

test('topic rounds are unavailable until KnowLeaf and an agent are configured', async t => {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const server = controlServer(new Governance(storage), { ownerId: 'owner', token: 'loopback-topics' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/v1';
  const headers = { Authorization: 'Bearer loopback-topics', 'Content-Type': 'application/json' };
  assert.equal((await fetch(base + '/knowleaf/day', { headers })).status, 404);
  const round = await fetch(base + '/operations/wechat-topics', { method: 'POST', headers, body: JSON.stringify({ projectId: 'wechat' }) });
  assert.deepEqual([round.status, (await round.json()).error], [404, 'topic_round_unavailable']);
});

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { HostRegistry, parseSshConfig } from '../dist/core/hosts.js';
import { Storage } from '../dist/core/storage.js';

const sshConfig = `# personal machines
Host aliyun
  HostName 47.0.0.1
  User root
  IdentityFile ~/.ssh/secret_key

Host box gpu-box
  HostName box.local
Host github.com
  HostName ssh.github.com
  User git
Host *
  ServerAliveInterval 30
Match host other
  User nobody
`;

test('ssh config aliases are read without wildcards or key paths', () => {
  assert.deepEqual(parseSshConfig(sshConfig), [
    { alias: 'aliyun', hostName: '47.0.0.1', user: 'root' },
    { alias: 'box', hostName: 'box.local', user: null },
    { alias: 'gpu-box', hostName: 'box.local', user: null },
    { alias: 'github.com', hostName: 'ssh.github.com', user: 'git' },
  ]);
});

async function setup(t, probe) {
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const directory = await mkdtemp(join(tmpdir(), 'perpetua-hosts-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sshConfigPath = join(directory, 'config');
  await writeFile(sshConfigPath, sshConfig);
  const probes = [];
  const hosts = new HostRegistry(storage.db, 'owner', { sshConfigPath, now: () => 1000, probe: async alias => {
    probes.push(alias);
    return probe(alias);
  } });
  return { storage, hosts, probes };
}

test('hosts start with the local machine and add ssh aliases as infrastructure', async t => {
  const { hosts, probes, storage } = await setup(t, async alias => alias === 'aliyun'
    ? { ok: true, output: 'Linux x86_64\naliyun-host' } : alias === 'gpu-box' ? { ok: false, output: '' }
      : { ok: false, output: 'line one\nssh: connect to host box.local port 22: Connection refused' });
  const empty = await hosts.overview();
  assert.deepEqual(empty.hosts.map(host => [host.id, host.kind]), [['local', 'local']]);
  assert.deepEqual(empty.candidates.map(item => [item.alias, item.address]), [['aliyun', 'root@47.0.0.1'], ['box', 'box.local'], ['gpu-box', 'box.local']]);

  assert.equal(hosts.add({ alias: 'aliyun', label: '阿里云', note: '公众号发布' }), true);
  assert.equal(hosts.add({ alias: 'box' }), true);
  assert.equal(hosts.add({ alias: '-oProxyCommand=evil' }), false, 'aliases that ssh would read as options are refused');
  assert.equal(hosts.add({ alias: 'local' }), false);
  assert.equal(await hosts.check('aliyun'), true);
  assert.equal(await hosts.check('box'), true);
  assert.equal(await hosts.check('unknown'), false, 'only registered hosts are probed');
  assert.deepEqual(probes, ['aliyun', 'box']);

  const overview = await hosts.overview();
  assert.deepEqual(overview.candidates.map(item => item.alias), ['gpu-box']);
  const aliyun = overview.hosts.find(host => host.id === 'aliyun');
  assert.deepEqual([aliyun.label, aliyun.note, aliyun.address, aliyun.check],
    ['阿里云', '公众号发布', 'root@47.0.0.1', { reachable: true, checkedAt: 1000, detail: 'aliyun-host · Linux x86_64' }]);
  const box = overview.hosts.find(host => host.id === 'box');
  assert.deepEqual([box.label, box.check.reachable, box.check.detail],
    ['box', false, 'ssh: connect to host box.local port 22: Connection refused']);
  assert.ok(!JSON.stringify(overview).includes('secret_key'), 'key paths never leave the ssh config');

  storage.db.prepare("INSERT INTO operations_publish_hosts VALUES ('owner','p1','box',1),('owner','p2','aliyun',1)").run();
  assert.equal(hosts.remove('box'), true);
  assert.equal(hosts.remove('box'), false);
  assert.deepEqual(storage.db.prepare('SELECT project_id FROM operations_publish_hosts').all().map(row => row.project_id), ['p2'],
    'a removed host no longer publishes for any project');
  assert.deepEqual((await hosts.overview()).hosts.map(host => host.id), ['local', 'aliyun']);

  assert.equal(hosts.add({ alias: 'gpu-box' }), true);
  assert.equal(await hosts.check('gpu-box'), true);
  assert.equal((await hosts.overview()).hosts.find(host => host.id === 'gpu-box').check.detail, '连接失败',
    'a silent ssh failure still says why');
});

test('hosts are listed, added, checked and removed over the control API', async t => {
  const { storage, hosts } = await setup(t, async () => ({ ok: true, output: 'Linux x86_64\nhost' }));
  const kernel = new Governance(storage);
  const server = controlServer(kernel, { ownerId: 'owner', token: 'loopback-hosts', hosts });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/v1';
  const headers = { Authorization: 'Bearer loopback-hosts', 'Content-Type': 'application/json' };
  const post = (path, value) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(value) });
  assert.equal((await fetch(base + '/hosts')).status, 401);
  assert.equal((await (await fetch(base + '/hosts', { headers })).json()).hosts[0].id, 'local');
  assert.equal((await post('/hosts', { alias: 'a b' })).status, 400);
  assert.equal((await (await post('/hosts', { alias: 'aliyun' })).json()).hosts[1].check, null);
  assert.equal((await (await post('/hosts/check', { alias: 'aliyun' })).json()).hosts[1].check.reachable, true);
  assert.equal((await post('/hosts/check', { alias: 'nope' })).status, 404);
  assert.deepEqual((await (await post('/hosts/remove', { alias: 'aliyun' })).json()).hosts.map(host => host.id), ['local']);

  const bare = controlServer(kernel, { ownerId: 'owner', token: 'loopback-hosts' });
  bare.listen(0, '127.0.0.1');
  await once(bare, 'listening');
  t.after(() => bare.close());
  const response = await fetch('http://127.0.0.1:' + bare.address().port + '/v1/hosts', { headers });
  assert.deepEqual([response.status, (await response.json()).error], [404, 'hosts_unavailable']);
});

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { scanSkills, skillFrontmatter } from '../dist/core/skills.js';
import { Storage } from '../dist/core/storage.js';

async function home(t) {
  const root = await mkdtemp(join(tmpdir(), 'perpetua-skills-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, '.agents', 'skills');
  const skill = async (name, text) => {
    await mkdir(join(directory, name), { recursive: true });
    if (text !== undefined) await writeFile(join(directory, name, 'SKILL.md'), text);
  };
  await skill('archify', '---\nname: archify\ndescription: Draw diagrams.\nlicense: MIT\n---\nbody');
  await skill('tech-essay-writer', '---\nname: tech-essay-writer\ndescription: |\n  Use for essays,\n  written in Chinese.\n---\n');
  await skill('no-manifest');
  await skill('renamed', '---\nname: other\ndescription: "quoted"\n---\n');
  await skill('bare', '---\nname: bare\n---\n');
  await mkdir(join(directory, '.hidden'));
  await writeFile(join(directory, 'README.md'), 'not a skill');
  return directory;
}

test('frontmatter keeps inline, quoted and block descriptions', () => {
  assert.deepEqual(skillFrontmatter('---\nname: a\ndescription: |\n  one\n  two\n---'), { name: 'a', description: 'one\ntwo' });
  assert.deepEqual(skillFrontmatter('---\nname: a\ndescription: >-\n  one\n  two\nother: x\n---'), { name: 'a', description: 'one two' });
  assert.deepEqual(skillFrontmatter("---\ndescription: 'x: y'\n---"), { name: undefined, description: 'x: y' });
  assert.deepEqual(skillFrontmatter('no frontmatter'), {});
  assert.deepEqual(skillFrontmatter('---\nname: a\ndescription: real\n--- \nname: body\ndescription: not this'), { name: 'a', description: 'real' },
    'a closing line with trailing spaces still ends the frontmatter');
});

test('the scan lists each skill and flags broken ones', async t => {
  const directory = await home(t);
  const catalog = await scanSkills(directory);
  assert.deepEqual(catalog.skills.map(skill => skill.name), ['archify', 'bare', 'no-manifest', 'renamed', 'tech-essay-writer']);
  const by = name => catalog.skills.find(skill => skill.name === name);
  assert.equal(by('tech-essay-writer').description, 'Use for essays,\nwritten in Chinese.');
  assert.equal(by('archify').problem, undefined);
  assert.match(by('no-manifest').problem, /缺少 SKILL\.md/);
  assert.match(by('bare').problem, /没有 description/);
  assert.match(by('renamed').problem, /name 是 other/);

  assert.deepEqual((await scanSkills(join(directory, 'none'))).skills, []);
});

test('skills are scanned over the control API', async t => {
  const directory = await home(t);
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const kernel = new Governance(storage);
  const server = controlServer(kernel, { ownerId: 'owner', token: 'loopback-skills', skills: directory });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/v1';
  const headers = { Authorization: 'Bearer loopback-skills' };
  assert.equal((await fetch(base + '/skills')).status, 401);
  const catalog = await (await fetch(base + '/skills', { headers })).json();
  assert.equal(catalog.directory, directory);
  assert.equal(catalog.skills.length, 5);

  const bare = controlServer(kernel, { ownerId: 'owner', token: 'loopback-skills' });
  bare.listen(0, '127.0.0.1');
  await once(bare, 'listening');
  t.after(() => bare.close());
  const response = await fetch('http://127.0.0.1:' + bare.address().port + '/v1/skills', { headers });
  assert.deepEqual([response.status, (await response.json()).error], [404, 'skills_unavailable']);
});

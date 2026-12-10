import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentRoster } from '../dist/core/agents.js';
import { contentReviewPrompt } from '../dist/business/editorial/content-review.js';
import { controlServer } from '../dist/core/control.js';
import { Governance } from '../dist/core/governance.js';
import { writerPrompt } from '../dist/business/editorial/operations.js';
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

test('写稿 and 审稿 can pin an installed skill over the control API, and the prompts name it', async t => {
  const directory = await home(t);
  const storage = await Storage.open(':memory:');
  t.after(() => storage.close());
  const kernel = new Governance(storage);
  const roster = new AgentRoster(storage.db, 'owner', { bins: {}, skills: directory });
  const server = controlServer(kernel, { ownerId: 'owner', token: 'loopback-skills', agents: roster });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const post = (role, skill) => fetch('http://127.0.0.1:' + server.address().port + '/v1/agents/skills', { method: 'POST',
    headers: { Authorization: 'Bearer loopback-skills', 'Content-Type': 'application/json' }, body: JSON.stringify({ role, skill }) });
  const pinned = role => roster.overview().roles.find(item => item.role === role);
  assert.deepEqual([pinned('operations.writer').skillPick, pinned('operations.writer').skill], [true, null], 'by default the agent picks');
  assert.equal(pinned('operations.topics').skillPick, false);

  const saved = await post('operations.writer', 'tech-essay-writer');
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).roles.find(item => item.role === 'operations.writer').skill, 'tech-essay-writer');
  assert.equal(roster.skill('operations.writer'), 'tech-essay-writer');
  assert.equal((await post('operations.reviewer', 'archify')).status, 200);
  for (const [role, skill] of [['operations.writer', 'missing'], ['operations.writer', 'no-manifest'], ['operations.writer', 'bare']]) {
    const refused = await post(role, skill);
    assert.deepEqual([refused.status, (await refused.json()).error], [409, 'skill_not_installed'], skill);
  }
  assert.equal((await post('operations.topics', 'archify')).status, 400, 'only 写稿 and 审稿 take a skill');
  assert.equal(roster.skill('operations.writer'), 'tech-essay-writer', 'a refused choice keeps the old one');

  assert.match(writerPrompt({ title: '题', angle: '角度', urls: [] }, roster.skill('operations.writer')), /请用 tech-essay-writer skill 写一篇公众号文章/);
  assert.match(writerPrompt({ title: '题', angle: '角度', urls: [] }), /请用你认为合适的写作 skill/);
  const frozen = { version: 2, title: '题', topic: { title: '题', angle: '角度', urls: [] },
    standards: { version: 2, report: '审稿' }, standardsDigest: 'a'.repeat(64),
    access: { root: '/tmp/draft', mode: 'read_only', instruction: '只读' },
    markdown: { path: 'final.md', absolutePath: '/tmp/draft/final.md', digest: 'a'.repeat(64), size: 1, mtimeMs: 0 },
    html: { path: 'final.wx.html', absolutePath: '/tmp/draft/final.wx.html', digest: 'b'.repeat(64), size: 100, mtimeMs: 0 },
    sources: [], uploadDigest: 'b'.repeat(64), packageDigest: 'a'.repeat(64) };
  assert.match(contentReviewPrompt(frozen, 'review-test', undefined, roster.skill('operations.reviewer')), /用 archify skill，写一份给老板看的完整审稿报告/);
  assert.match(contentReviewPrompt(frozen, 'review-test'), /用你认为合适的审稿 skill/);
  const review = contentReviewPrompt(frozen, 'review-test', undefined, roster.skill('operations.reviewer'));
  assert.match(review, /仅审下面列出的正文 Markdown 和核对事实所需的来源/);
  assert.match(review, /即使审稿 skill 要求看排版，也跳过该步骤/);
  assert.match(review, /\/tmp\/draft\/final\.md/);
  assert.doesNotMatch(review, /final\.wx\.html|uploadDigest|排版未核验/);
  const reviewerInput = JSON.parse(review.split('\n冻结材料：\n').at(-1));
  assert.equal(Object.hasOwn(reviewerInput, 'html'), false);
  assert.equal(reviewerInput.packageDigest, frozen.packageDigest);
  assert.equal(reviewerInput.reviewId, 'review-test');

  assert.equal((await post('operations.writer', null)).status, 200);
  assert.equal(roster.skill('operations.writer'), undefined, 'clearing lets the agent pick again');
});

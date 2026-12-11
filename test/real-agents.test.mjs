import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { approvedClaudeReviewKey,claudeReviewCliReady } from '../dist/core/claude-review-auth.js';
import { locateAgent } from '../dist/core/agents.js';
import { contentReviewPrompt, freezeContent, parseReviewReceipt } from '../dist/business/editorial/content-review.js';
import { deliveryPrompt, runDeliveryAgent } from '../dist/business/engineering/engineering-delivery.js';
import { runReviewAgent } from '../dist/business/editorial/operations.js';

// These tests start the installed Claude Code, Codex and DSH CLIs with the exact arguments the daemon uses. They
// spend real model calls, so they run only when PERPETUA_REAL_AGENTS=1 and skip each tool that is not installed.
// Binaries come from PERPETUA_AGENT_{CLAUDE,CODEX,DSH}_BIN, PATH or the app bundles, as in the daemon.
const enabled = process.env.PERPETUA_REAL_AGENTS === '1';
const bins = Object.fromEntries(['claude', 'codex', 'dsh'].map(kind => {
  try { return [kind, locateAgent(process.env[`PERPETUA_AGENT_${kind.toUpperCase()}_BIN`], kind)]; } catch { return [kind, undefined]; }
}));
const skip = kind => !enabled ? 'set PERPETUA_REAL_AGENTS=1 to call the installed agent CLIs'
  : !bins[kind] ? `${kind} CLI is not installed` : false;

for (const kind of ['codex', 'claude', 'dsh']) {
  test(`${kind}: delivers in a subdirectory session, makes the change, and resumes that session there`,
    { skip: skip(kind), timeout: 20 * 60_000 }, async t => {
      const root = await mkdtemp(join(tmpdir(), `perpetua-real-${kind}-`));
      t.after(() => rm(root, { recursive: true, force: true }));
      const repo = join(root, 'repo');
      const sub = join(repo, 'packages', 'app');
      await mkdir(sub, { recursive: true });
      execFileSync('git', ['-C', repo, 'init', '-q']);
      await writeFile(join(repo, 'value.mjs'), 'export default 0;\n');
      const agent = { kind, bin: bins[kind] };
      const scope = { projectId: 'demo', goal: 'Change value.mjs in the repository root so that it exports 1.' };
      const context = { note: 'real CLI test; the repository root is two directories above the session directory' };
      let usage = '';
      const sessions = [];
      // A session that was started in a subdirectory is first created there, as the Owner would have done.
      const first = await runDeliveryAgent(agent, repo, deliveryPrompt(scope, context) + `\n仓库根目录是 ${repo}。`, undefined,
        stdout => { usage = stdout; }, { sessionId: null, cwd: realpathSync(sub), context, recordSession: id => sessions.push(id) });
      assert.ok(first?.text, 'the agent returned a recognizable completion receipt');
      assert.ok(first.sessionId, 'the agent reported its session');
      assert.ok(usage.length > 0);
      assert.match(await readFile(join(repo, 'value.mjs'), 'utf8'), /export default 1/);

      // Resuming must find the session from its own directory.
      const resumed = await runDeliveryAgent(agent, repo, 'Reply with the single word ok. Do not change any files.', undefined, () => {},
        { sessionId: first.sessionId, cwd: realpathSync(sub), context });
      assert.ok(resumed?.text, 'the resumed session answered');
      assert.ok(resumed.sessionId);
    });

  test(`${kind}: the independent reviewer returns a receipt that verifies against the frozen package`,
    { skip: kind==='claude' ? skip(kind) || (!approvedClaudeReviewKey() && 'Dedicated paid reviewer route not authorized')
      : 'Selected backend has no verified tool-less editorial runner', timeout:10*60_000 },async t=>{
      if (!await claudeReviewCliReady(bins[kind])) return t.skip('Installed Claude does not support isolated reviewer mode');
      const draft = await mkdtemp(join(tmpdir(), `perpetua-real-review-${kind}-`));
      t.after(() => rm(draft, { recursive: true, force: true }));
      await mkdir(join(draft, 'sources'));
      await writeFile(join(draft, 'sources', 'release.md'),
        '来源：https://example.com/release（读取时间 2026-12-01）\n\nNode.js 24 于 2025 年 5 月发布。\n该版本把 npm 升级到 11。\n');
      await writeFile(join(draft, 'final.md'),
        '# Node.js 24 的两处变化\n\nNode.js 24 于 2025 年 5 月发布。\n\n该版本把 npm 升级到 11。\n\n其余变化本文不展开。\n');
      const frozen = await freezeContent(draft, 'Node.js 24 的两处变化', { title: 'Node.js 24', angle: '版本变化', urls: ['https://example.com/release'] });
      const reviewId = `review-real-${kind}`;
      const raw = await runReviewAgent({ kind, bin: bins[kind] }, await contentReviewPrompt(frozen, reviewId));
      assert.ok(raw, 'the reviewer returned text');
      const review = parseReviewReceipt(raw, frozen, reviewId);
      assert.equal(review?.status, 'completed', 'structured root must complete this exact review and package:\n' + raw.slice(0, 2000));
      assert.equal(review.result.reviewId, reviewId);
      assert.equal(review.result.packageDigest, frozen.packageDigest);
      assert.ok(review.result.report.trim());
    });
}

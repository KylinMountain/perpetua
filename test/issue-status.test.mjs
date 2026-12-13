import assert from 'node:assert/strict';
import { test } from 'node:test';
import { draftIssueStatus, engineeringIssueStatus, ideaIssueStatus, issueStatusLabels, ownerHoldDetail } from '../dist/core/issue-status.js';

const shown = view => view.statusLabel + (view.statusNote ? ' · ' + view.statusNote : '');

test('all three departments share the seven Multica labels', () => {
  assert.deepEqual(Object.values(issueStatusLabels), ['Backlog', 'Todo', 'In Progress', 'In Review', 'Done', 'Blocked', 'Cancelled']);
  assert.equal(shown(engineeringIssueStatus('awaiting_resource')), 'Todo · 等额度');
});

test('内容创作部 drafts map each internal state onto a status with the step as a sub-label', () => {
  const draft = { draftState: 'failed', draftDetail: 'pending', stage: 'write', jobState: 'pending', jobReason: null, revision: 0,
    cancellation: 'none', publication: null, publicationDetail: null };
  const table = [
    [{}, 'Todo · 等写稿'],
    [{ jobState: 'waiting' }, 'Todo · 等写稿'],
    [{ jobState: 'waiting', jobReason: 'daily_call_limit' }, 'Todo · 写稿 · 等额度'],
    [{ jobState: 'running', draftState: 'writing', draftDetail: null }, 'In Progress · 写稿'],
    [{ stage: 'review', jobState: 'pending', draftState: 'written' }, 'Todo · 等审稿'],
    [{ stage: 'review', jobState: 'running', draftState: 'written' }, 'In Progress · 审稿'],
    [{ stage: 'review', jobState: 'pending', jobReason: 'review_finalization', draftState: 'written' }, 'Todo · 等登记审稿结果'],
    [{ stage: 'review', jobState: 'waiting', jobReason: 'provider_quota', draftState: 'written' }, 'Todo · 审稿 · 等额度'],
    [{ stage: 'review', jobState: 'waiting', jobReason: '尚未配置本机可用的独立审稿 agent', draftState: 'written' }, 'Todo · 等可用审稿工具'],
    [{ stage: 'write', jobState: 'pending', jobReason: 'owner_revision', revision: 1, draftState: 'written', publication: 'held', publicationDetail: 'revising' },
      'Todo · 等改稿'],
    [{ stage: 'review', jobState: 'waiting', jobReason: 'revision_finalization', revision: 1, draftState: 'written' }, 'Todo · 等交回改稿'],
    [{ stage: 'review', jobState: 'complete', draftState: 'written', publication: 'waiting' }, 'In Review · 审完了，等你定'],
    [{ stage: 'review', jobState: 'complete', jobReason: 'revised', revision: 1, draftState: 'written', publication: 'waiting' }, 'In Review · 改完了，等你定'],
    [{ stage: 'review', jobState: 'complete', draftState: 'written', publication: 'publishing' }, 'In Progress · 上传草稿箱'],
    [{ stage: 'review', jobState: 'complete', draftState: 'written', publication: 'published' }, 'In Review · 在草稿箱，等你群发（要改就说）'],
    [{ stage: 'review', jobState: 'complete', draftState: 'written', publication: 'published', publicArticle: true }, 'Done · 已发布'],
    [{ stage: 'review', jobState: 'complete', draftState: 'written', publication: 'held', publicationDetail: ownerHoldDetail }, 'Backlog · 先放着'],
    [{ stage: 'review', jobState: 'complete', draftState: 'written', publication: 'failed' }, 'Blocked · 上传失败'],
    [{ stage: 'review', jobState: 'complete', draftState: 'written', publication: 'held', publicationDetail: 'upstream_material_changed' }, 'Blocked · 工程材料变了'],
    [{ stage: 'write', jobState: 'blocked', jobReason: 'interrupted', draftState: 'failed', draftDetail: 'interrupted' }, 'Blocked · 写稿结果不明'],
    [{ stage: 'write', jobState: 'blocked', jobReason: 'interrupted', draftState: 'failed', draftDetail: 'interrupted', turnRunning: true }, 'In Progress · 写稿 · DSH 还在跑'],
    [{ stage: 'write', jobState: 'blocked', jobReason: 'owner_revision', revision: 1, draftState: 'failed', turnRunning: true }, 'In Progress · 改稿 · DSH 还在跑'],
    [{ stage: 'review', jobState: 'blocked', jobReason: 'review_interrupted', draftState: 'written' }, 'Blocked · 审稿卡住'],
    [{ cancellation: 'draining', jobState: 'running' }, 'In Progress · 正在停'],
    [{ cancellation: 'unknown', jobState: 'blocked' }, 'Blocked · 取消后不确定是否已停'],
    [{ cancellation: 'cancelled', jobState: 'blocked', jobReason: 'cancelled' }, 'Cancelled'],
  ];
  for (const [change, expected] of table) assert.equal(shown(draftIssueStatus({ ...draft, ...change })), expected, JSON.stringify(change));
});

test('实验室 ideas map each internal state onto a status with the step as a sub-label', () => {
  const table = [
    [{ state: 'captured', phase: 'captured' }, 'Backlog · 记下了'],
    [{ state: 'parked', phase: 'parked' }, 'Backlog · 暂存'],
    [{ state: 'triaged', phase: 'research', attemptState: 'queued' }, 'Todo · 等开始'],
    [{ state: 'triaged', phase: 'research', attemptState: 'queued', waitReason: 'lab_capacity' }, 'Todo · 等开始'],
    [{ state: 'triaged', phase: 'research', attemptState: 'running' }, 'In Progress · 研究'],
    [{ state: 'triaged', phase: 'prototype', attemptState: 'running' }, 'In Progress · 做原型'],
    [{ state: 'proposed', phase: 'conclusion' }, 'In Review · 研究有结论，等你定'],
    [{ state: 'proposed', phase: 'review' }, 'In Review · 研究有结论，等你定'],
    [{ state: 'converted', phase: 'converted' }, 'Done · 转成项目'],
    [{ state: 'triaged', phase: 'research', attemptState: 'queued', waitReason: 'lab_weekly_budget' }, 'Blocked · 等本周实验室额度'],
    [{ state: 'triaged', phase: 'research', attemptState: 'unknown', waitReason: 'execution_unknown' }, 'Blocked · 执行情况不明，实验室在核对'],
    [{ state: 'triaged', phase: 'research', attemptState: 'unknown', waitReason: 'dsh_still_running' }, 'In Progress · 研究 · DSH 还在跑'],
    [{ state: 'triaged', phase: 'stopped', stopReason: 'budget_limit' }, 'Blocked · 这次研究的额度用完了'],
    [{ state: 'triaged', phase: 'stopped', stopReason: 'prototype_failed' }, 'Blocked · 原型没做成'],
    [{ state: 'discarded', phase: 'discarded' }, 'Cancelled'],
  ];
  for (const [facts, expected] of table) assert.equal(shown(ideaIssueStatus(facts)), expected, JSON.stringify(facts));
});

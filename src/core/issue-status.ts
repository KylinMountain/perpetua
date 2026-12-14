/** Multica's issue statuses, as the 老板 sees them. Every department keeps its own state machine and maps each
 * internal state onto one of these, with the department's own step as a short Chinese note. */
export const issueStatusLabels = { backlog: 'Backlog', todo: 'Todo', in_progress: 'In Progress', in_review: 'In Review',
  done: 'Done', blocked: 'Blocked', cancelled: 'Cancelled' } as const;
export type IssueStatus = keyof typeof issueStatusLabels;
export type IssueStatusView = { status: IssueStatus; statusLabel: string; statusNote?: string };

export function issueView(status: IssueStatus, note?: string | null): IssueStatusView {
  return { status, statusLabel: issueStatusLabels[status], ...(note ? { statusNote: note } : {}) };
}

// 研发部. An offered scope waits for his approval and starts nothing until then, so it is parked like Backlog.
const engineeringStatus: Record<string, IssueStatus> = { backlog: 'backlog', offered: 'backlog', queued: 'todo', awaiting_resource: 'todo',
  awaiting_worker: 'in_progress', running: 'in_progress', interrupted: 'in_progress', draining: 'in_progress', unknown_start: 'in_progress',
  in_review: 'in_review', done: 'done', blocked: 'blocked', cancelled: 'cancelled' };
const engineeringNotes: Record<string, string> = { offered: '等你批准', awaiting_resource: '等额度', awaiting_worker: '等原进程退出',
  interrupted: '中断，待核对', draining: '正在停', unknown_start: '启动情况不明，确认原进程已停后用 confirm-stopped' };
export function engineeringIssueStatus(state: string, waitReason?: string | null, startPending = false): IssueStatusView {
  if (state === 'running' && startPending) return issueView('todo', '已登记启动，等执行器确认');
  if (state==='awaiting_worker' && waitReason==='dsh_receipt_needs_attention')
    return issueView('blocked','结果仍未确认，已停止自动核对；可重新核对原回执');
  if (state==='awaiting_worker' && waitReason==='dsh_receipt_checkpoint_missing')
    return issueView('blocked','缺少本轮 DSH 回执定位信息，不能确认结果或重新运行');
  if (state==='awaiting_worker' && waitReason==='dsh_status_unavailable')
    return issueView('blocked','执行结果未确认，后台稍后核对');
  const observingDsh = state === 'awaiting_worker' && waitReason === 'dsh_still_running' ? 'DSH 还在跑' : undefined;
  return issueView(engineeringStatus[state] ?? 'in_progress', observingDsh ?? engineeringNotes[state]);
}

// 内容创作部: one 公众号 draft, from its job, its upload decision and any cancellation.
export type DraftFacts = { draftState: string | null; draftDetail?: string | null; stage?: string | null; jobState?: string | null;
  jobReason?: string | null; revision?: number | null; sourceRewrite?: boolean; cancellation?: string | null; publication?: string | null; publicationDetail?: string | null;
  /** article_links has the public article: it went out, which is Done (docs/29-tickets.md §8). */
  publicArticle?: boolean;
  ownerConfirmedPublication?: boolean;
  nativePhase?: string|null;
  /** Its last turn's end was missed, but DSH reports that turn still running. */
  turnRunning?: boolean;
  checkingDsh?: boolean;
  dshEnded?: boolean };
/** The detail an upload decision records when the 老板 answered "先不发". */
export const ownerHoldDetail = '你选了先不发。';
export function draftIssueStatus(facts: DraftFacts): IssueStatusView & { turnRunning?: true } {
  const { draftState, stage, jobState, jobReason, cancellation, publication, publicationDetail } = facts;
  if (cancellation === 'cancelled') return issueView('cancelled');
  if (cancellation === 'draining') return issueView('in_progress', '正在停');
  if (cancellation === 'unknown') return issueView('blocked', '取消后不确定是否已停');
  if (facts.publicArticle) return issueView('done', '已发布');
  if (facts.ownerConfirmedPublication) return issueView('done', '你已确认发表');
  // In the 草稿箱 it still waits for him to send it out; it is not published, so it can still be rewritten.
  if (publication === 'published') return issueView('in_review', '在草稿箱，等你群发（要改就说）');
  if (publication === 'publishing') return issueView('in_progress', '上传草稿箱');
  const rewriting = facts.sourceRewrite || jobReason === 'owner_source_rewrite';
  const revising = !rewriting && ((facts.revision ?? 0) > 0 || jobReason === 'owner_revision' || jobReason === 'revision_finalization');
  const writerStep = rewriting ? '重写' : revising ? '改稿' : '写稿';
  const writerDone = rewriting ? '重写好了，等你看稿' : revising ? '改好了，等你看稿' : '写好了，等你看稿';
  if (jobReason==='editorial_pilot_retired') return issueView('blocked','旧试点已停用，保留原稿');
  if (jobState==='blocked' && jobReason==='rate_limited')
    return issueView('blocked',stage==='review'?'DSH 限流，审稿已结束':'DSH 限流，本轮未确认成稿');
  if (stage === 'write' && jobReason === 'writer_recovery_queued') return issueView('todo', '未交稿，已安排一次恢复');
  if (stage === 'write' && jobState === 'blocked' && jobReason === 'revision_unchanged')
    return issueView('blocked', rewriting ? '重写交回了相同正文，原稿保留；可再发起重写' : '改稿没有改出新版，现稿保留；可在原稿单重试');
  if (stage === 'write' && jobState === 'blocked' && jobReason === 'writer_ended_without_verified_package')
    return issueView('blocked', '写稿已结束，未交付完整稿件；保留已有文件，可在原稿单重试');
  if (jobReason === 'writer_handoff')
    return issueView('in_review', writerDone);
  if (facts.turnRunning) return {
    ...issueView('in_progress', (stage === 'review' && !revising ? '审稿' : writerStep) + ' · DSH 还在跑'),
    turnRunning: true,
  };
  if (facts.checkingDsh) return issueView('blocked', '内容创作部仍在核对 DSH 会话是否已停');
  if (facts.dshEnded) return issueView('blocked', 'DSH 已结束，结果待确认');
  if (jobState==='running' && facts.nativePhase==='launch_committed') return issueView('todo','已登记启动，等执行器确认');
  if (jobState==='running' && facts.nativePhase==='unknown') return issueView('blocked','执行情况不明，待核对原尝试');

  if (jobState && jobState !== 'complete') {
    if (jobState === 'blocked') return issueView('blocked', stage === 'review' ? '审稿卡住'
      : draftState === 'written' ? '写完了，审稿没开始' : '写稿结果不明');
    if (jobState === 'pending' || jobState === 'waiting') {
      if (jobReason === 'review_finalization') return issueView('todo', '等登记审稿结果');
      if (jobReason === 'revision_finalization') return issueView('todo', '等交回改稿');
      if (jobReason === '尚未配置本机可用的独立审稿 agent') return issueView('todo', '等可用审稿工具');
      if (jobReason === '本机暂时找不到已选择的写稿 agent') return issueView('todo', '等可用写稿工具');
      const step = stage === 'review' && !revising ? '审稿' : writerStep;
      if (jobReason === 'daily_call_limit' || jobReason === 'provider_quota') return issueView('todo', `${step} · 等额度`);
      return issueView('todo', '等' + step);
    }
    if (stage === 'review' && !revising) return issueView('in_progress', '审稿');
    if (stage === 'review') return issueView('in_progress', '改稿');
    // A write that has not started yet is a chosen topic waiting for its writer.
    const started = jobState === 'running' || draftState === 'writing' || draftState === 'written' || revising || rewriting
      || (draftState === 'failed' && facts.draftDetail !== 'pending');
    if (!started) return issueView('todo', '等写稿');
    return issueView('in_progress', writerStep);
  }
  if (publication === 'failed') return issueView('blocked', publicationDetail === 'upload_outcome_unknown'
    ? '草稿箱上传结果待核对，不会重推' : '上传失败');
  if (jobReason === 'owner_draft_ready' && (!publication || publication === 'waiting'))
    return issueView('in_review', writerDone);
  if (publication === 'waiting') return issueView('in_review', revising ? '改完了，等你定' : '审完了，等你定');
  if (publication === 'held' && publicationDetail === 'upload_reconciled_not_applied') return issueView('in_review', '已核对未写入，未安排重推');
  if (publication === 'held') return publicationDetail === ownerHoldDetail ? issueView('backlog', '先放着')
    : issueView('blocked', publicationDetail === 'upstream_material_changed' || publicationDetail === 'cancelled_or_source_changed'
      ? '工程材料变了' : '暂缓上传');
  if (jobState === 'complete') return issueView('in_review', '等你定');
  if (draftState === 'written') return issueView('in_review', '写完了');
  if (draftState === 'writing') return issueView('in_progress', '写稿');
  return issueView('blocked', '没写成');
}

// 实验室: one idea, from the idea's own state and its latest exploration.
export type IdeaFacts = { state: string; phase: string; waitReason?: string | null; attemptState?: string | null; stopReason?: string | null };
const labBlocked: Record<string, string> = { lab_weekly_budget: '等本周实验室额度', project_or_portfolio_budget: '等项目预算',
  budget_limit: '这次研究的额度用完了', attempt_limit: '次数用完了', deadline: '到期停了', prototype_failed: '原型没做成',
  authorization_changed: '授权变了', execution_unknown: '执行情况不明，实验室在核对', prototype_reconciliation_required: '原型执行需核对',
  invalid_research_report: '研究结果读不出来', research_backend_unavailable: '没有可用的研究工具', prototype_bridge_unavailable: '研发部没接上',
  saved_execution_output_unavailable: '保存的结果读不出来', research_material_save_failed: '研究材料没保存下来' };
// Waits that clear by themselves: the work is arranged and starts when a slot or quota frees up.
const labWaiting = new Set(['lab_capacity', 'local_node_grant_unavailable', 'project_paused', 'existing_commitment_priority',
  'idea_exploration_accepted', 'research_admission_failed']);
export function ideaIssueStatus(facts: IdeaFacts): IssueStatusView {
  const { state, phase, waitReason, attemptState } = facts;
  if (phase === 'closed') return issueView('done', '已结题');
  if (state === 'discarded') return issueView('cancelled');
  if (state === 'converted') return issueView('done', '转成项目');
  if (state === 'parked') return issueView('backlog', '暂存');
  if (phase === 'conclusion') return issueView('in_review', '研究有结论，等你定');
  if (phase === 'stopped') return issueView('blocked', labBlocked[facts.stopReason ?? waitReason ?? ''] ?? '研究停了');
  if (phase === 'captured' && state === 'captured') return issueView('backlog', '记下了');
  // A turn whose end was missed while DSH still works on it is research in progress, not stuck work.
  if (attemptState === 'unknown' && waitReason === 'dsh_still_running') return issueView('in_progress', '研究 · DSH 还在跑');
  if (phase==='prototype') {
    if (waitReason==='prototype_running_confirmed') return issueView('in_progress','做原型');
    if (waitReason==='prototype_queued_confirmed') return issueView('todo','等研发开始做原型');
    if (attemptState==='unknown') return issueView('blocked',labBlocked[waitReason??'']??'原型执行需核对');
  }
  if (attemptState === 'unknown') return issueView('blocked', labBlocked.execution_unknown);
  if (waitReason && labBlocked[waitReason]) return issueView('blocked', labBlocked[waitReason]);
  if (phase === 'research' || phase === 'prototype') {
    if (attemptState === 'launch_committed') return issueView('todo','已登记启动，等执行器确认');
    if (attemptState === 'running') return issueView('in_progress', phase === 'prototype' ? '做原型' : '研究');
    return issueView('todo', waitReason && !labWaiting.has(waitReason) ? '等开始：' + waitReason : '等开始');
  }
  // A report from before review was removed waits for the 老板 like a conclusion.
  if (phase === 'review') return issueView('in_review', '研究有结论，等你定');
  return issueView('todo', '等开始');
}

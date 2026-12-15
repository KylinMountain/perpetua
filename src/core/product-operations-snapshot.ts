import { z } from 'zod';

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const epoch = count.max(8_640_000_000_000_000);
const rangeCount = count.nullable();
const ruleStates = z.strictObject({ active: count, failed: count }).refine(v => v.failed <= v.active);
export const productOperationsSnapshot = z.strictObject({
  version: z.literal(1),
  source: z.literal('tradingagents.sqlite.v1'),
  capturedAt: epoch,
  windowStart: epoch,
  newAccounts: rangeCount,
  olderReauthenticated: rangeCount,
  scheduledRules: ruleStates.nullable(),
  unansweredFeedback: rangeCount,
}).refine(s => s.capturedAt - s.windowStart === 30 * 86_400_000, 'expected a 30-day UTC window');

export type ProductOperationsSnapshot = z.infer<typeof productOperationsSnapshot>;
export const productOperationsFact = 'product-operations-snapshot';
// A manual observation can miss one daily check. It must not become current advice indefinitely.
export const productOperationsMaxAge = 2 * 86_400_000;
export const isEmptySnapshot = (s: ProductOperationsSnapshot) =>
  s.scheduledRules === null && s.unansweredFeedback === null && s.newAccounts === null && s.olderReauthenticated === null;

export function sameOperationsSignal(a: ProductOperationsSnapshot, b: ProductOperationsSnapshot) {
  // Rolling account counts drift even without new problems. A change in coverage does matter.
  return a.scheduledRules?.active === b.scheduledRules?.active && a.scheduledRules?.failed === b.scheduledRules?.failed
    && a.unansweredFeedback === b.unansweredFeedback && (a.newAccounts === null) === (b.newAccounts === null)
    && (a.olderReauthenticated === null) === (b.olderReauthenticated === null);
}

function observedAt(s: ProductOperationsSnapshot) {
  return new Date(s.capturedAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

export function currentOperationsSummary(s: ProductOperationsSnapshot, summary: string, now: number) {
  if (isEmptySnapshot(s)) return 'TradingAgents｜全部指标未知，请检查数据源后重新采集。';
  if (now - s.capturedAt > productOperationsMaxAge)
    return 'TradingAgents｜' + observedAt(s) + ' 的快照已过期（超过 48 小时），请重新采集再判断。';
  return summary;
}

export function summarizeProductOperations(s: ProductOperationsSnapshot, previous?: ProductOperationsSnapshot) {
  const n = (value: number | null) => value === null ? '未知' : String(value);
  const rules = s.scheduledRules, before = previous?.scheduledRules;
  const ratio = (r: NonNullable<ProductOperationsSnapshot['scheduledRules']>) => r.failed + '/' + r.active;
  const changed = rules && before && (before.active !== rules.active || before.failed !== rules.failed);
  const trend = changed ? ratio(before) + ' → ' : '';
  const verify = '核对同一规则的自然调度和新报告；漏推另查送达记录。';
  let action = '';
  if (!rules) action = '请先核对规则数据源。';
  else if (changed && before.active > rules.active && before.failed > rules.failed)
    action = '启用数减少，可能有规则被停用，不能确认恢复。' + verify;
  else if (rules.failed) action = '先查失败原因，修复后' + verify;
  else if (!rules.active) action = '没有启用的规则，无法验证恢复。';
  else if (before?.failed) action = '失败数归零，不能确认恢复。' + verify;
  else action = '未见失败，不代表每条都已成功运行。';
  const previousPending = previous?.unansweredFeedback;
  const feedback = previousPending != null && s.unansweredFeedback != null && previousPending !== s.unansweredFeedback
    ? previousPending + ' → ' + s.unansweredFeedback : n(s.unansweredFeedback);
  return 'TradingAgents｜最近一次失败的定时规则 ' + trend + (rules ? ratio(rules) : '未知') +
    '（失败数/启用数，非运行失败率）。' + action +
    '待回复反馈 ' + feedback + (s.unansweredFeedback ? '，建议先分类。' : '。') +
    '近30天注册 ' + n(s.newAccounts) + '，老账号重新认证 ' + n(s.olderReauthenticated) + '（非留存）。' +
    '手动分析完成率、流量、成本与收入未接入。观测于 ' + observedAt(s) + '。';
}

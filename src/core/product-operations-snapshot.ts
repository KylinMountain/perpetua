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
export function summarizeProductOperations(s: ProductOperationsSnapshot) {
  const n = (value: number | null) => value === null ? '未知' : String(value);
  return 'TradingAgents 只读快照｜' +
    '近30天注册 ' + n(s.newAccounts) + '，老账号重新认证 ' + n(s.olderReauthenticated) + '（非留存）；' +
    '最近一次失败的定时规则 ' + (s.scheduledRules ? s.scheduledRules.failed + '/' + s.scheduledRules.active : '未知') +
    '（非运行失败率）；待回复反馈 ' + n(s.unansweredFeedback) + '。' +
    '手动分析完成率、流量、成本与收入未接入。' +
    (s.scheduledRules?.failed ? ' 建议先核对失败原因，修复后以正常调度成功产出验收。'
      : s.unansweredFeedback ? ' 建议先分类待回复反馈，不自动发送。' : '');
}

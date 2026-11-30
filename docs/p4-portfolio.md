# P4 多项目、用量凭据和周期报告

`portfolio-budget BUDGET_UNITS` 限制同一 daemon 数据库中所有项目的已结算用量及预留。项目自己的上限同时生效，相互包含的工作区串行执行。用量统一到操作者选定的单位。

`report-interval SECONDS` 将汇总写入事件流，设为 0 关闭。重启错过的多次触发合并成一份。从 `events AFTER_SEQUENCE` 分页读取。CLI `report` 按项目集中展示待批准、已阻塞、失败和待核对任务。

## 导入已确认用量

操作者先将提供方账单或长期记录中的一笔运行汇总为如下 JSON，再执行 `perpetual confirm-usage receipt.json`。运行 ID 可从 `report` 查询。

```json
{
  "dispatchId": "dispatch-uuid",
  "provider": "provider-name",
  "receiptId": "billing-export-row-id",
  "usedUnits": 8
}
```

每次运行接收一条最终凭据。相同的提供方和凭据 ID 可幂等重放。已入账凭据与重投不一致时拒绝写入。用量、预算敞口和审计在同一事务更新。旧的估算额仍见审计记录。运行中或状态不明的运行不能由账单导入直接结算。

本阶段验证了本地导入。正式提供方凭据仍需手动导入。后续版本支持[周期报告 Webhook 投递](always-on-delivery-plan.md#scheduled-report-delivery)。

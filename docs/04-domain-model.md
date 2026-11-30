# 03 领域模型与生命周期
所有聚合包含 id、version、createdAt、updatedAt；归属实体必须具备 ownerId/projectId。时间 UTC，金额整数最小单位，未知值显式表示。
| 实体 | 必需属性 | 语义 |
|---|---|---|
| Portfolio | ownerId, priorities, resourcePolicy | 多项目组合 |
| Project | charter, workspaceRefs, stewardId, health | 持久经营责任 |
| Goal | parentId?, baseline, target, criteria, priority, reviewAt | 长期目标及可验证子目标 |
| Observation | source, capturedAt, evidenceRef, freshness | 已观察事实，不是推测 |
| Plan | goalId, snapshotVersion, alternatives, rationale, steps | 有版本的候选行动 |
| Task | planId, goalId, deliverable, criteria, dependencies, risk | 可验收的工作单元 |
| Dispatch | taskId, attempt, adapter, sessionRef, leaseEpoch | 执行尝试 |
| Mandate | scope, actions, expiry, constraints, policyVersion | Owner 授权 |
| Decision | proposalDigest, verdict, reason, policyVersion | 冻结的裁决 |
| Approval | requestDigest, owner, expiresAt, verdict | 指定动作批准 |
| Reservation | account, dimensions, amount, period, state | 资源预留 |
| Evidence | provenance, hash, observedAt, artifactRef | 不可变证据引用 |
| Evaluation | criteriaVersion, evidenceIds, verdict, verifier | 验收记录 |
| Outcome | goalId, evaluationId, contribution, uncertainty | 有证据的目标贡献 |
| MemoryRecord | kind, sourceRefs, validity, supersedes | 可追溯知识 |
## 状态机
Project: draft → active ↔ paused → archived；health 独立 healthy/stalled/blocked/degraded。Goal: proposed → active → achieved/abandoned；active 可暂停；achieved 需 Outcome 支持。Plan: proposed → admitted/rejected/superseded。Task: proposed → authorized → queued → running → verifying → accepted；可进入 blocked/failed/cancelled；重试须新 Dispatch 与新裁决。Dispatch: queued → claimed → running → succeeded/failed/cancelled/unknown；unknown 必须 reconcile，不允许简单等同失败。Approval: pending → approved/rejected/expired/withdrawn；仅一次消费或明确授权可重复。Reservation: held → settled/released；不确定成本进入 pending_reconciliation 并保持风险敞口。
## 约束
Task accepted 不代表 Goal achieved；Project active 不意味着有任务运行；等待审批是依赖关系而非全局锁；一条外部事件可以关联多个项目，但权限按项目分别验证。过期或被替代计划不得创建新任务。历史记录追加不可静默重写；更正以新版本及原因记录。

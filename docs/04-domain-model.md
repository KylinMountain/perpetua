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

## v2：补充聚合、状态及不变量
| 聚合 | 关键字段 | 生命周期 |
|---|---|---|
| Employee | ownerId, role, capabilityRefs, charterVersion, responsibilityIds | configured/active/suspended/retired |
| AgentProfile | employeeId, skills, adapterRequirements, version | enabled/disabled |
| Idea | ownerId, origin, text, disposition, linkedProjectId | captured/triaged/proposed/parked/converted/discarded |
| Responsibility | projectId, employeeId, charterVersion, scope, reviewAt | proposed/active/paused/transferring/ended |
| Commitment | responsibilityId, goalId, dueCondition, deliverable, criteria, nextReviewAt | pending/fulfilled/overdue/waived/cancelled |
| Charter | projectId, ownerId, revision, goals, delegation, budgets, constraints | draft/active/superseded |
| OperatingCycle | projectId, employeeId, generation, triggerIds, snapshotVersion, step, nextWake | queued/running/waiting/completed/failed/superseded |
| Source / Subscription | identity, scope, cursor, freshness, projectId | enabled/degraded/paused/revoked |
| Session | dispatchId or cycleId, adapterRef, cursor, contextVersion | starting/active/interrupted/waiting/closed/unknown |
| ResourceAccount | providerRef, unit, window, limit, confidence, observedAt | available/limited/unknown/disabled |
| AttentionRequest | decisionDigest, dependencyIds, urgency, reviewAt, deliveryKey | pending/delivered/resolved/expired/withdrawn |
Goal 新增 kind、cyclePolicy、metricDefinition、baselineEvidence、stopCondition、strategyVersion、parentGoalId。Achievement 一次完成；Maintenance/Growth/Recurring 按窗口记录评价并保持 active；Research 依据可证伪问题与证据结论结束；Exploratory 有预算、期限和继续/停止裁决。目标层级禁止循环，冲突进入治理决策。目标或章程修订使依赖旧版本的未执行计划失效，运行中任务按风险重新裁决。Commitment 到期未满足自动 overdue 并安排复盘，不自动取消或伪造完成。
同一责任仅有一名当前 accountable Employee；转交原子更新归属与 generation，旧周期不可再提交决策。Agent/Profile/Session 不拥有长期责任；Employee 退休须先处理所有责任。项目隔离以 ownerId/projectId 复合约束维护，不能借 Memory 或事件关联跨授权访问。

## v3：组织与运营领域扩展
| 实体 | 必要字段与关系 | 生命周期 |
|---|---|---|
| Department | ownerId, function, roleIds, enabled | enabled/disabled |
| Role | departmentId, responsibilities, capabilityRequirements, delegationPolicyRef | active/retired |
| RoleAssignment | employeeId or agentProfileId, roleId, projectId, scope, version | proposed/active/revoked |
| WorkRequest | fromRole, toRole, goalId, taskId, expectedDeliverable, criteria | proposed/accepted/blocked/completed/cancelled |
| ChannelAccount | projectId, provider, externalAccountId, scopes, credentialRef, capabilities | configured/active/degraded/revoked |
| MetricDefinition | key, version, unit, aggregation, window, source, denominator, dimensions | draft/active/retired |
| MetricObservation | metricVersion, channelId, windowStart/end, value or unknown, observedAt, revision, evidenceId | provisional/final/corrected |
| ContentItem | projectId, goalId, channelId, revision, artifactHash, publicationRef | idea/draft/review/approved/scheduled/publishing/published/unknown/withdrawn |
| Campaign | goalId, channelIds, budgetRef, contentIds, baselineRef, observationWindow | proposed/authorized/running/observing/reviewed/cancelled |
| Experiment | hypothesis, metricVersion, baseline, design, guardrails, costLimit, window, verdict | proposed/authorized/running/observing/analyzing/concluded/stopped |
| Feedback | source, externalId, projectId, evidenceRef, category, disposition | captured/triaged/linked/dismissed |
| BusinessOutcome | goalId, metricVersion, window, baseline, observedChange, attributionConfidence, evidenceIds | assessed/corrected |
发布和实验状态不得仅依据模型自述推进；未知外部结果进入 reconcile。RoleAssignment 不产生 Mandate；所有跨职能请求均需权限、预算和依赖检查。指标版本与实验设计冻结，修订追加新记录，不覆盖历史。BusinessOutcome 是 Outcome 的业务度量类型，不另设竞争性权威状态。

## v4：基础设施领域
| 实体 | 关键字段 | 生命周期 |
|---|---|---|
| Asset | ownerId, provider, externalRef, ownership, allowedProjects, costAccount | proposed/registered/retired |
| Node | assetId, nodeId, identityVersion, trustProfile, capabilitiesVersion, lastHeartbeat | enrolling/ready/draining/offline/quarantined/revoked |
| NodeCapability | nodeId, os/arch, toolVersions, isolation, resourceCapacity, observedAt | observed/stale/unsupported |
| ExecutionEnvironment | nodeId, projectId, workspaceRef, isolationProfile, credentialScope | preparing/ready/in_use/cleanup/quarantined |
| Placement | dispatchId, nodeId, capabilityVersion, resourceReservationIds, leaseEpoch | reserved/claimed/running/released/unknown |
| ManagedService | assetId, projectId, serviceRef, desiredState, observedState, runbookVersion | registered/active/degraded/paused/retired |
| Artifact | dispatchId, projectId, digest, bytes, mediaType, storageRef, provenance | staged/verified/retained/deleted |
| MaintenanceCommitment | commitmentId, asset/serviceRef, checkPolicy, nextReviewAt | 复用 Commitment 状态 |
Asset 不必对应计算节点（例如域名、对象存储或部署目标）；节点健康不等于可信或具备执行权限。Node 身份、Role、能力声明均不授予 Mandate。Placement 绑定 Dispatch 尝试、节点和 fencing epoch；任一版本变化须在启动前复查。服务期望状态与实际状态分离。

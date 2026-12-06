# 04 权威领域模型
实体均含 id、version、时间戳及适用 owner/project scope；关联使用复合外键；事实、推测、提议、裁决、产物、成果分离。金额整数最小单位；时间 UTC，周期明确时区；unknown 显式。
| 聚合 | 关键字段 | 权威状态 |
|---|---|---|
| Portfolio | priorities, resourcePolicy | owner 管理 |
| Employee | ownerId, departmentRef, roleRefs, instructionVersion, capabilityRefs | configured/active/suspended/retired |
| Project | charterRevision, workspaceRefs, health | draft/active/paused/archived |
| Idea | origin, text, linkedProject, relatedIdeaRefs, explorationRefs, decisionRef | captured/triaged/proposed/parked/converted/discarded |
| Charter | project, goals, delegation, budgets, constraints | draft/active/superseded |
| Responsibility | employeeId, projectId, charterRevision, reviewAt | proposed/active/paused/transferring/ended |
| Goal | responsibilityId, kind, parentId, criteria, baseline, target, reviewAt, stopCondition | proposed/active/paused/achieved/abandoned |
| Commitment | responsibilityId, goalId, kind, deliverable, dueCondition, criteria, reviewAt | pending/overdue/fulfilled/waived/cancelled |
| OperatingCycle | responsibilityId, generation, triggerIds, snapshot, step, nextWake | queued/running/waiting/completed/failed/superseded |
| Plan | goalId, snapshotVersion, steps, alternatives | proposed/admitted/rejected/superseded |
| Task | planId, goalId, dependencies, criteria, risk | proposed/authorized/queued/running/verifying/accepted/blocked/failed/cancelled |
| Dispatch | taskId, attempt, adapter, leaseOwner, leaseEpoch, incarnation, sessionRef | queued/claimed/running/succeeded/failed/cancelled/unknown |
| Session | employeeId, scope, workspaceRef, integrationRef, nativeSessionRef, executionRefs, cursor, contextVersion | starting/active/interrupted/waiting/closed/unknown |
| Mandate | scope, action, expiry, constraints, policyVersion | active/revoked/expired |
| Decision | commandDigest, verdict, reasons, policyVersion | immutable |
| Approval | digest, owner, expiry, consumption | pending/approved/rejected/expired/withdrawn/consumed |
| ResourceAccount | resourceRef, dimension, unit, window, limit, confidence | available/limited/unknown/disabled |
| Reservation | dispatchId, resourceAccount, amount, state | held/pending_reconciliation/settled/released |
| Evidence/Evaluation/Outcome | provenance, hash / criteriaVersion, verdict / goalId, contribution | append-only evidence and verdict, corrections linked |
| Observation | source, externalId, freshness, evidenceRef | current/stale/unknown |
| IntegrationInstance/Subscription | driver/version, capabilities, projectGrants / scope,cursor | configured/enabled/degraded/paused/revoked |
| MemoryRecord/Episode | kind, scope, sources, validity | candidate/validated/superseded/withdrawn as applicable |
| AttentionRequest | digest, dependencyIds, urgency, reviewAt | pending/delivered/resolved/expired/withdrawn |
## 专业领域（复用核心状态与执行）
| 实体 | 关键字段 | 权威状态 |
|---|---|---|
| Department/Role/RoleAssignment | function, responsibilities, projectScope, version | enabled/disabled or active/revoked |
| Team | departmentRef, intakeEmployeeId, memberRoleRefs, version | enabled/disabled |
| WorkRequest | from/toRole, recipientType(employee/team), recipientId, leadEmployeeId, responsibilityId, goalId, commitmentId, taskId, correlationId, criteria, dependencies | proposed/accepted/blocked/completed/cancelled |
| ChannelAccount/ChannelStrategy | integrationRef, accountScope, audience, editorialPolicy, version | configured/active/paused/revoked; strategy draft/active/superseded |
| Content/ContentRevision | projectId, immutable artifactHash, revision | idea/draft/review/ready/archived; revisions immutable |
| Publication | contentRevisionId, channelAccountId, intentId, externalId, target, approvalRef | proposed/authorized/scheduled/publishing/published/failed/unknown/cancelled/withdrawn |
| MeasurementSpec | commitmentId, publication/campaign subject, metricVersion, window, retryDeadline, nextReviewAt | no independent state; Commitment authoritative |
| Campaign | goalId, publicationIds, budget, baseline, window | proposed/authorized/running/observing/reviewed/cancelled |
| MetricDefinition/MetricObservation | metricVersion, subjectRef, window, dimensions, value, sourceRevision | definition active/retired; immutable observation with quality/revision |
| Experiment | hypothesis, designRevision, primaryMetric, guardrails, budget | proposed/authorized/running/observing/analyzing/concluded/stopped |
| Feedback/Opportunity | source evidence, scope, hypothesis, disposition | captured/triaged/linked/parked/dismissed |
| BusinessOutcome | outcomeId, subject, window, attribution, baseline | Outcome subtype, no competing verdict |
| Asset/Node | ownership, externalRef, projectGrants / identityVersion, capabilitiesVersion, trust, heartbeat | asset registered/retired; node enrolling/ready/draining/offline/quarantined/revoked |
| Placement | dispatchId, nodeId, capabilityVersion, capacityHoldRefs | held/release_pending/released only; no execution state or lease authority |
| ExecutionEnvironment | node, project, workspace, isolation | preparing/ready/in_use/cleanup/quarantined |
| ManagedService | asset, desiredState, observedState, maintenancePolicy, currentDeploymentRef | registered/active/degraded/paused/retired |
| Release/Deployment | artifact digest, version / service, target, release, intent, previousDeployment | release immutable; deployment proposed/authorized/deploying/verified/failed/unknown。已回滚由后续 verified Deployment 关联推导 |
| Artifact | digest, bytes, project, producer, storageRef | staged/verified/retained/deleted |
| FinanceEntry | sourceReceipt, project/allocation, currency, amount, kind | append-only posted/correction; unknown exposure separate |
## 状态与权威约束
员工 Agent 对应 Employee，执行后端与 Session 独立记录。Team 为部门内的派单对象，成员和默认收单人关系不授予权限。WorkRequest 接受时具有唯一 leadEmployeeId；直接派人由本人牵头，团队收单后记录具名牵头人，请人协助保留原牵头人。牵头转交须有接受回执并校验版本，不隐式转移项目 Responsibility。整体委托按 correlationId 关联现有目标、承诺和工单，各记录保留项目作用域；汇总进度为读模型，跨项目交接分别验证授权。执行和验收记录实际员工、轮次与产物版本，作者不能签署自己产物的独立验收。以上为 [26](26-secretary-led-team.md) 的目标契约，具体迁移与场景仍待实现。[29 工单设计](29-tickets.md) 在同一 WorkRequest 业务记录上补充稳定编号、七态展示、追加要求及交付代次；研发 PR 交付单的当前有效 PR 全部合并且无已知剩余工作、未知执行或保持开放的有效决定时可自动收尾，非 PR 交付按各自流程；Done 可 Reopen，历史交付不重新关闭新代次。收尾与追加要求按同一工单版本原子核对，具体契约见 [29 §5、§7](29-tickets.md)。工单收尾不伪造 Task 验收或 Commitment 兑现，不另建可独立派工的 Ticket 状态机。

Session 的员工归属与作用域创建后固定；秘书的 Owner 协调作用域和项目任务作用域分开，Idea 研究仍关联已授权实验室项目。executionRefs 关联使用该上下文的既有 Dispatch 或 OperatingCycle，不复制它们的执行状态；新尝试保留自己的 attempt、授权与预算记录。工作区引用按 owner/node/canonical path 识别，原生会话引用包含 integration/node/backend/session ID；仅有相同路径或可见的 DSH 分组不足以认定员工归属或访问权限。个人目录与项目目录是存储映射，不产生新责任或调度器。字段、迁移及验收目标见 [28](28-workspaces-and-sessions.md)，尚未实现统一登记的范围见 [27](27-team-implementation.md)。

Idea 可在 Owner 作用域先 captured，未立项不妨碍记录；归类后为 triaged，有版本的方案提交决定时为 proposed，暂存为 parked，明确放弃为 discarded，保留来源与裁决。研究和原型执行关联已授权实验室项目下的 Research／Exploratory Goal、承诺与工单；研究进度由关联任务展示，不扩展 Idea 执行状态。linkedProject 和探索引用不授予访问权限。converted 需有对应的 Owner 决定和已建立的下游目标、工单或项目引用，报告交付不等于转化。继续有限研究、复查暂存想法、跨部门协助均沿用既有授权、预算、唤醒与去重边界，详见 [26](26-secretary-led-team.md)。

Idea 暂存或放弃须在同一事务记录其状态／版本、关联目标的暂停或终止、未兑现承诺的保留或取消、新派发及旧决定的失效、停止与核对意图；只处理该想法的探索引用，不停止共享项目的其他想法。在途及未知结果按原执行核对，迟到证据不得复活旧计划或推进转化。parked 按约定条件及有效授权恢复；discarded 需 Owner 新授权才能重新探索，converted 由下游目标继续，旧唤醒不得重开。

Goal 类型见 14：持续目标按窗口评价不自动 achieved。每项责任唯一 accountable Employee；转交更新 generation。任务 accepted 仅表示冻结标准通过，不等于目标完成。Task 重试须新 Dispatch/attempt；Dispatch 是唯一执行状态，Placement 只管理容量绑定，Session 只记录上下文。Dispatch queued→claimed→running→terminal/unknown；unknown 仅经可信核对转 terminal，不允许自动转 queued。过期授权或计划不得启动新动作。Approval 仅由授权主体裁决，单次消费与 intent 同事务；拒绝及撤回不删除审计。所有外部动作使用唯一 intent，实际结果 unknown 禁止盲重放。
Content 创作状态不被发布、测量覆盖。Publication 独立于 Content，一稿可多账号多次发布；每次 intent 绑定不可变 revision 与授权。published/withdrawn 是历史事实；编辑/撤回为新受治理动作。测量窗口一个 Commitment，具 MeasurementSpec；晚到数据更正 Outcome/报告而非重写已兑现承诺。ManagedService desired/observed 分离；currentDeployment 仅验证后 CAS 更新。Role、Node、Integration、记忆均非授权来源。完整转换 guard、SQL/JSON Schema 和 fixtures 在 M0 按本契约实现，不能凭空新增竞争状态。

# 10 接口、持久化和实施约定
## Control API
首版本地 authenticated HTTP/IPC，远程访问默认关闭。命令包含 commandId、actor、projectId、expectedVersion、payload；返回 verdict、reason、entityVersion、decisionId。相同 commandId 和摘要重复返回原结果；相同 ID 不同摘要拒绝。
命令：CreateProject, ActivateCharter, SetGoal, UpdatePriority, GrantMandate, RevokeMandate, ProposePlan, AdmitTask, PauseProject, ResumeProject, ApproveAction, RejectAction, CancelDispatch, RecordEvidence, VerifyOutcome, SetBudget, EmergencyStop。
查询：PortfolioStatus, ProjectHealth, GoalProgress, PendingDecisions, BudgetExposure, ExecutionHistory, AuditTrail, Reports。事件流只读且可用 cursor 补读；UI 不直接操作 DB。
## SQLite schema 逻辑表
projects, goals, observations, plans, tasks, task_dependencies, dispatches, mandates, policies, decisions, approvals, budget_accounts, reservations, usage_ledger, evidence, evaluations, outcomes, memory_records, inbox, outbox, wakeups, audit_events, reports, schema_migrations。
主键与外键、项目范围复合约束、commandId 唯一、source/eventId 唯一、dispatch task/attempt 唯一、lease epoch、预算整数非负约束。索引覆盖 dueAt/status、projectId/updatedAt、goalId、correlationId。事务通过统一 repository 接口；迁移前备份，失败不得继续启动。
## 操作入口
CLI 建议：perpetua init/start/status/stop/project/goal/budget/approve/reject/pause/resume/report/audit。MVP 可先 CLI + 简单 Web，不等待桌面。运行日志与项目报告分离；数据导出包含 schema version 和来源；敏感内容默认不公开。所有 API 和事件 schema 版本化。

## v2：跨模块事务契约
新增命令：CaptureIdea, TriageIdea, ProposeCharter, ActivateResponsibility, TransferResponsibility, EndResponsibility, RecordCommitment, ReviewCommitment, RegisterSource, UpdateSubscription, RecordObservation, StartCycle, CheckpointCycle, ProposeExperience, ValidateExperience, RevokeExperience, ResolveAttention。命令信封增加 actorType/actorId、idempotencyKey、correlationId、causationId、schemaVersion、expectedVersions、canonicalDigest；服务端生成可信身份，禁止客户端声明 Owner 身份。规范 JSON 排序和整数单位，摘要绑定语义参数及版本；重复 key+digest 返回原裁决，冲突拒绝。
事务 A：inbox insert + source cursor checkpoint + normalized observation + wakeup；事务 B：claim cycle + generation；事务 C：plan admission + decision + budget holds + dispatch + outbox；事务 D：dispatch claim + epoch；事务 E：result/evidence + verifying + verifier outbox；事务 F：evaluation + outcome + usage settlement（用量未知独立 pending）+ commitment update + wakeup + audit；事务 G：approval/revoke + invalidation + affected wakeups/cancel outbox。任何外部调用在事务之外；CAS 失败重读，不覆盖。SQLite 单写者事务确保并发预留，远程 worker 不直接访问 DB。
新增表 employees, agent_profiles, ideas, charters, responsibilities, commitments, operating_cycles, sources, subscriptions, sessions, workspaces, resource_accounts, attention_requests, episodes, experience_candidates, command_receipts, action_intents。跨项目引用使用复合外键；每责任 active owner 唯一、cycle active generation 唯一、usage ledger external usage id 唯一、approval consumption 唯一。定义读模型从权威表派生，可重建；审计与业务变更同事务。版本冲突/非法状态/权限拒绝/预算不足/未知外部结果均有独立 reason code。
首版接口结构可按此实现；完整 JSON Schema、SQL migration 和测试 fixture 是 M0 交付物，不声称本文已经提供可运行 schema。

## v3：经营命令与持久化
新增 RegisterRole/AssignRole/RequestWork/AcceptHandoff、RegisterChannel/GrantChannelScope、DefineMetric/IngestMetric/CorrectMetric、ProposeCampaign/ApprovePublication/RecordPublication/ReconcilePublication、ProposeExperiment/StartExperiment/StopExperiment/ConcludeExperiment、TriageFeedback/RecordBusinessOutcome。全部复用 command receipt、CAS、decision、audit、outbox；发布提交 intent+budget hold+outbox 同事务，外部调用在事务外，回执事务更新 publicationRef/unknown 及测量 wakeup。指标入库与游标、观察唤醒同事务。
新增表 departments, roles, role_assignments, work_requests, channel_accounts, metric_definitions, metric_observations, content_items, campaigns, experiments, feedback, business_outcomes, publication_intents。指标唯一键涵盖版本、账号、窗口、维度、来源 revision；发布 idempotency key 绑定内容版本和目标账号；外部 ID 在账号范围唯一。读模型不得把 missing 转成 0。

## v4：节点和资产契约
新增 RegisterAsset、IssueEnrollment、EnrollNode、UpdateCapabilities、RecordHeartbeat、DrainNode、RevokeNode、ProposePlacement、ClaimDispatch、RenewLease、ReportExecutionEvent、RegisterArtifact、ReconcilePlacement、RegisterManagedService、ProposeMaintenance。Owner/Node/Agent 身份与作用域分别认证；节点仅可操作自身已授权 dispatch。控制端事务：placement+资源预留+dispatch+outbox；claim+epoch；execution event receipt+checkpoint；result+artifact verification+settlement/reconcile+wakeup。心跳不得成为权限来源。
新增 assets,nodes,node_capabilities,execution_environments,placements,managed_services,artifacts,node_enrollment_tokens,node_event_receipts,service_observations。节点 ID+身份版本、dispatchId+attempt、event sequence、artifact digest、单次 enrollment 消费唯一；租约 CAS 使用 epoch。凭据仅存 secretRef。远端协议版本、大小限制、错误码与 retry semantics 见 23-distributed-execution.md；M0 实现 LocalNode 契约，远程协议测试在对应阶段交付。

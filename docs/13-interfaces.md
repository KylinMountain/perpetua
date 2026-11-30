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

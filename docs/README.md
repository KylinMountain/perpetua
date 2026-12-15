# Perpetua — 统一产品与实施规范
本目录为唯一规范入口，取代此前 v1–v4 逐轮追加的主文档。历史通过 Git 保留；旧阶段交付、差距报告、研究与 ADR 为参考，不证明当前实现符合规范。设计从 Owner 愿景推导，允许以 DSH、Paperclip、Multica、Orca、Octop 固定版本源码为参考，不以 Perpetua 现有业务代码为依据。

实现与目标的差异、有限持续推进和恢复契约见 [25：持续责任闭环的当前实现](25-responsibility-loops.md)。该文记录实际行为及验证边界，不将目标规范视为已交付能力。

[讨论室使用说明与截图](24-secretary-departments.md#8-讨论室) · [PP-00129 接手指南（Claude Code / Dot / Codex）](reviews/PP-00129-handoff.md)

## 阅读顺序
- [愿景](00-vision.md) / [产品需求](01-requirements.md)
- [架构](03-architecture.md) / [领域模型与权威状态](04-domain-model.md)
- [员工与责任](14-employee.md) / [自主经营](10-stewardship.md) / [组织](19-organization.md)
- [治理](05-governance.md) / [资源预算](11-budget.md) / [记忆及验收](12-memory-evaluation.md)
- [感知](15-observation.md) / [运行时](06-runtime.md) / [执行适配器](07-agent-adapters.md)
- [运营](20-operations.md) / [ADR 006 素材库浏览与开稿](adr/006-secretary-materials.md) / [ADR 009 首稿一次会话写完](adr/009-one-session-first-draft.md) / [ADR 010 跨平台草稿边界](adr/010-channel-drafts-through-wechatsync.md) / [分析与实验](21-analytics-experiment.md)
- [基础设施](22-infrastructure.md) / [多节点协议](23-distributed-execution.md)
- [Owner 体验](16-owner-experience.md) / [接口与事务](13-interfaces.md)
- [多 Agent 方案协商与评审](proposals/multi-agent-deliberation.md) / [ADR 011 协商与实施授权](adr/011-design-decisions.md)
- [员工 daemon 使用指南](employee-operations.md)
- [产品运营闭环 RFC](proposals/product-operations-loop.md)
- [秘书与部门](24-secretary-departments.md) / [P6 桌面改版](p6-desktop-v2.md)
- [个人助手与员工团队设计提案](adr/002-employee-work-orders.md)
- [秘书接单、部门员工、默认编制、想法探索与持续交付（产品需求与验收）](26-secretary-led-team.md)
- [默认团队、具名交付与实验室的实现记录](27-team-implementation.md)
- [员工个人空间、项目工作区与任务会话（目标设计与验收）](28-workspaces-and-sessions.md)
- [工单：老板开单、续办和 Git 关联](29-tickets.md) / [ADR 003 工单实现约束](adr/003-tickets.md)
- [实施路线](08-roadmap.md) / [验收矩阵](17-acceptance.md)
- [外部源码论证](02-reference-research.md) / [许可证](09-license-review.md) / [修订追踪](18-review-v2.md)
## 规范规则
MUST 表示必要条件；SHOULD 表示推荐且偏离需 ADR。领域状态以 04 为准，事务以 13 为准，安全以 05/23 为准，阶段以 08/17 为准；专业文档不得复制竞争状态机。冲突不得由实现者自行猜测，先修规范。未知外部结果不得等同失败；未知指标不得等同零。本文是待实现及测试的设计基准，不是完成证明。

## 什么时候写 ADR

修改共用机制、数据归属、权限边界，或作了以后容易被改回去的长期产品取舍，建议在 `docs/adr/` 写一页：背景、决定、为什么没选另一条路、怎么验。普通功能写清行为和验收即可；文案、样式和按现有规则修 bug 不额外写 ADR。

## 设计提案

- [每周运营：公众号原创与已有项目](proposals/weekly-owner-operations.md)：精选与原创双轨、单项目推进、经营简报和首周验收。
- [Pika 对话与 Work 执行分离（v2）](proposals/pika-work-v2.md)：总架构、消息时序、后台领单与端到端验收。

## 评审记录

以下为固定版本的实现评审与建议；目标规范、当前实现和验收证据分别维护。

- [2026-12-03 设计与实现评审：从部门工作流到持续责任闭环](reviews/2026-12-03-design-implementation-review.md)：基于 `6dfdc0c` 核对秘书、研发、运营及治理链路，记录差距、收敛建议和行为验收场景。


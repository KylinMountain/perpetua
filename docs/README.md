# Perpetua 产品与实施规范 v1.0

本目录是新设计的权威入口。设计基于 Owner 的个人 AI 员工愿景，并允许以 DSH Super Agent、Paperclip、Multica、Orca、Octop 的外部源码为参考。不得以 Perpetua 现有业务代码作为设计输入或兼容约束。源码参考须记录固定 SHA、文件、调用链、局限、许可证及复用决策；未经验证的候选不能宣称已经实现。产品规范与运行证据独立。

## 主文档（按阅读顺序）
- [00-vision.md](00-vision.md)
- [01-requirements.md](01-requirements.md)
- [03-architecture.md](03-architecture.md)
- [04-domain-model.md](04-domain-model.md)
- [05-governance.md](05-governance.md)
- [06-runtime.md](06-runtime.md)
- [07-agent-adapters.md](07-agent-adapters.md)
- [08-roadmap.md](08-roadmap.md)
- [10-stewardship.md](10-stewardship.md)
- [11-budget.md](11-budget.md)
- [12-memory-evaluation.md](12-memory-evaluation.md)
- [13-interfaces.md](13-interfaces.md)
- [外部源码研究](02-reference-research.md)
- [许可证与复用](09-license-review.md)
- [ADR](adr/)

旧阶段交付记录、研究记录与历史差距分析保留用于追溯，不得覆盖本规范或作为现有实现符合新规范的证明。发生冲突以本目录主文档为准。具体架构选择仍需外部源码论证与实验验收。

## v2 修订入口
新增详细设计：[Employee 与责任](14-employee.md)、[Observation](15-observation.md)、[Owner Experience](16-owner-experience.md)、[验收矩阵](17-acceptance.md)、[Review 整改追踪](18-review-v2.md)。原主文档 v2 章节优先于旧冲突表述；后续实现以本目录为准。旧阶段记录仅供历史追溯。外部源码论证尚未全部完成，不得标记最终定稿或宣称实现。

## v3 经营职能扩展
新增 [组织职能](19-organization.md)、[运营与增长](20-operations.md)、[数据分析与实验](21-analytics-experiment.md)。v3 扩展 v2，不替代责任、权限、资源与 Runtime 基础；如发生冲突以较新章节为准。验收矩阵扩展至 A39。

## v4 基础设施扩展
新增 [基础设施资产与自主运维](22-infrastructure.md)、[多节点执行协议](23-distributed-execution.md)。单机优先、控制面与执行面契约先行；远端节点按需开放。验收矩阵扩展至 A51；不要求 Owner 购买额外设备。

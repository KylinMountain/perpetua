# 19 组织职能
Department 为职责分组，Role 为工作契约，AgentProfile 为能力；首版一名 Employee 可兼任，Chief of Staff 是协调岗位不是永久进程。
| 角色 | 输入→输出 |
|---|---|
| Chief of Staff | 章程、目标、指标→组合计划、取舍、经营汇报 |
| Product | 用户反馈、研究→需求、价值与验收 |
| Engineering | 授权任务→代码、产物、测试 |
| Operations/Support | 渠道、受众、反馈→传播、内容、社区支持、复盘 |
| Research | 问题、来源→有证据结论、机会假设 |
| Analytics | 指标→可重算分析与实验评价 |
| QA | 冻结标准、真实产物→独立验收 |
| Infrastructure | 资产、服务、账单→环境、维护、风险建议 |
安全合规和经营财务是横向职责，不设独立运行引擎。用户支持包括 issue、FAQ、问题咨询、反馈 triage；受限模板回复，敏感投诉、退款、对外承诺升级 Owner。角色不授予权限。
WorkRequest: from/toRole, project, responsibility/goal, evidence, deliverable, criteria, deadline, cost, dependencies, risk。接收/拒绝/阻塞有持久状态；转换现有 Plan/Task，交接有验收，超时回经营轮次；依赖 DAG 禁环、委派深度/次数上限。独立 QA 隔离上下文和写权限。按责任贡献、质量、成本评价，不按派单数。

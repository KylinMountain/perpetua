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

Owner 导入带来源摘要的反馈后，投诉、退款和对外承诺进入支持审核。缺陷和功能请求可标记为需求候选，继续立项或执行走各自授权流程。当前实现保留摘要、来源证据和裁决历史，自动渠道接收与对外回复仍按后续阶段验收。
WorkRequest: from/toRole, project, responsibility/goal, evidence, deliverable, criteria, deadline, cost, dependencies, risk。接收/拒绝/阻塞有持久状态；转换现有 Plan/Task，交接有验收，超时回经营轮次；依赖 DAG 禁环、委派深度/次数上限。独立 QA 隔离上下文和写权限。按责任贡献、质量、成本评价，不按派单数。

本机交接支持同项目已登记请求作为依赖，每个请求最多八项依赖，最长链三层。接受凭据绑定单项请求，工作仍走同一派发、预算和验收路径。依赖项只有在截止前通过独立验收才放行下游。逾期取消未启动的派发并唤醒项目，迟到证据留存。M4 的真实 Adapter 交付、风险策略及跨角色协作仍按阶段验收。

关于接单员工身份、秘书回执、跨 runtime 续办和工程并行恢复，见[员工工单设计提案](adr/002-employee-work-orders.md)。

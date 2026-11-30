# 19 Organization — 个人 AI 公司的职能设计

## 目标
以一个 Owner、一个 accountable Employee 起步，提供按需组合的组织职能。Chief of Staff 是协调岗位而不是额外常驻 Agent。Department 是职责集合，Role 是工作契约；AgentProfile 提供能力，Session 提供运行上下文。允许一人兼任、多项目共享能力，但责任、权限和上下文必须清晰。

| 职能 | 责任 | 输入 | 交付物 |
|---|---|---|---|
| Chief of Staff | 责任经营、跨职能协调、组合计划 | Charter、目标、指标、阻塞 | 经营计划、资源建议、报告 |
| Product | 用户价值、需求、采用障碍 | 反馈、数据、研究 | 需求、优先级建议、验收标准 |
| Engineering | 实现、维护、交付 | 授权任务、需求 | 代码、产物、测试证据 |
| Operations | 宣传、内容、社区、增长 | 产品价值、渠道、目标 | 活动、素材、发布回执、复盘 |
| Research | 技术、竞品、市场调查 | 研究问题 | 有来源结论、不确定性 |
| Analytics | 指标计算、基线、异常、实验分析 | 可验证数据 | 指标、数据质量、分析结论 |
| QA | 独立质量与风险核验 | 冻结标准、产物 | 验收证据、缺陷与风险 |

## 责任分派
Charter 声明所需职能和 accountable Employee；RoleAssignment 绑定项目、角色、能力、范围与版本。选择 Agent 由 Resource Broker 按能力、权限、隔离、成本和额度完成。角色名称不授予权限。首版允许静态角色模板和同一模型承担不同任务，但独立验收须使用隔离上下文、独立证据读取和无 Worker 写权限；不可仅以换一个 prompt 宣称独立。

## 协作契约
WorkRequest 含 fromRole/toRole、projectId、goalId、责任/承诺关联、输入证据、交付物、验收、期限、成本上界、依赖与风险。接收方可接受、拒绝或报告阻塞；接受不等于权限裁决。转换为现有 Plan/Task/Dispatch。交接必须持久化并触发目标轮次；重复请求按 digest 去重，依赖 DAG 禁止环；最大委派深度与次数由章程限制。跨项目资源冲突交 Portfolio，战略冲突交 Owner；不存在部门自行无限扩权或互相反复派单。

## 典型协作
Open source：Analytics 发现采用差距→Research 比较公开定位与传播方式→Product 形成采用障碍假设→Engineering 改进安装/Demo→QA 验收→Operations 准备宣传→治理批准发布→Analytics 测量→Chief of Staff 复盘。非技术内容项目可跳过 Engineering；没有有效行动则等待。各职能共享项目记忆及证据，不共享未授权账号凭据。

## 组织治理
部门绩效按责任贡献、质量和成本衡量，不按任务数量。Owner 可以修改岗位配置、暂停角色、调整资源或接管责任。默认不开启独立 HR、财务、销售等部门；按真实业务需要扩展角色模板，避免组织模拟开销。角色迁移不改变历史责任与审计。

## v4：Infrastructure / DevOps 职能
增加基础设施部门（可由同一 Employee 兼任）：资产登记、环境准备、健康/容量监控、受控部署、备份恢复、云成本优化及安全维护。输入为资产清单、服务目标、监控和账单；交付物为可验证环境、运行证据、维护记录、风险/扩容/降配建议。它不拥有默认 root、生产或云账户管理权限；通过现有 WorkRequest、Mandate、Resource Broker 和 QA 验收协作。详见 22-infrastructure.md。

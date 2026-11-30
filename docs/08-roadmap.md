# 08 统一实施路线
以纵向产品闭环推进，先单机、后远端；不按部门建独立引擎。各阶段为新规范目标，不是现有代码状态。每阶段交付代码、固定版本依赖、迁移、可重复测试命令及输出、风险/缺口、验收证据、Git commit。具体测试映射见 17；未通过必要门禁不得启动真实高风险操作。
| 阶段 | 交付 | 退出条件 |
|---|---|---|
| M0 可信内核 | TS workspace、domain/state guards、JSON Schema、SQLite migrations、Command Bus、默认拒绝、幂等/审计、虚拟时钟、FakeAdapter、LocalNode/Integration 公共端口 | A4 基础去重、A13 责任归属约束的契约基础、A29 角色非授权；迁移/事务测试 |
| M1 最小员工 | 两项目、Idea/Charter、Employee/Responsibility、Goal/Commitment、认知轮次、模拟来源/渠道、基本授权/资源 hold、Fake 执行及独立验收、重启、基本 Inbox/report、单机容量匹配 | 无用户消息的两个项目有经验证成果；等待不全局阻塞；模拟发布确认与测量闭环；安全/恢复基本测试通过 |
| M2 完整治理 | 审批/撤权、Reference Monitor 受控工具与隔离、资源账本、共享 grant、Session/记忆、Attention、指标/实验、Publication 和测量契约 | 故障注入、实际本地隔离拒绝测试、授权/预算/状态一致；真实副作用启用前门禁 |
| M3 真实单机 | DSH bridge、独立 daemon、受控 workspace/LocalNode、真实只读 Source/Channel、备份恢复、受控测试部署 | 真实跨轮次执行、取消、恢复、独立验收；平台能力核验；未证实隔离不承载生产秘密 |
| M4 经营扩展 | Codex/Claude、Resource Broker、跨部门、运营策略/机会、指标分析/实验、经营财务、服务维护与成本 | 受控真实数据、跨 adapter/共享资源、运营及运维闭环；对外动作另有授权 |
| M5 Owner 工作台 | Web/Desktop、沟通、决策中心、经营与资产报告、安装/升级/导出 | 不依赖 UI 常驻；Owner 仅做战略/关键决定；报告/迁移验证 |
| M6 多节点（按需） | 一台受控远端 Linux、身份轮换、租约、fencing、spool、产物、断线核对、灾难恢复；后续 macOS/云 | 真实远端安全/故障验收；不得以模拟宣称真实多机；无自动 HA |
M0–M2 对 fake 与本地安全契约先验证，M3/M4 将对应测试复用于真实 adapter；M6 不是个人 AI 员工最小闭环前置。外部源码复用须完成 02 的证据等级和许可证审查，未通过则使用独立实现或保留阻塞。真实试点先受控项目/测试账号、无敏感凭据，明确授权；不等待固定七天才做架构验证。生产长期运行证据另行获取，不将虚拟时钟等同真实持续经营。

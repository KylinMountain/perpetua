# 外部工程源码参考规范

产品愿景是第一约束，外部成熟工程是机制与实现选择的参考基准，Perpetua 当前业务代码不参与设计推导。

| 项目 | 研究方向 | 当前证据 |
|---|---|---|
| [DSH Super Agent](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/8c32a9dc5d72c033816c6a8110b37f40cf94fba4) | Intake、Eval、Mandate、Session、Bundle、持久副作用 | 已有部分静态审计，见 research/dsh.md |
| [Paperclip](https://github.com/paperclipai/paperclip/tree/629281b1e8a4bae014d682a99aa6cd790508414d) | 项目、预算、Adapter、Heartbeat | 已读取部分源码；完整调用链及复用验证待核验 |
| [Multica](https://github.com/multica-ai/multica) | Daemon、协作、远程执行 | 待固定版本与许可证核验 |
| [Orca](https://orca.dev/docs/cli/orchestration) | 编排、Dispatch、工作空间隔离 | 待定位源码、固定版本与许可证核验 |
| [Octop](https://github.com/TencentCloud/Octop) | Always-on、ACP、渠道、记忆 | 待固定版本与许可证核验 |

每个架构决策必须明确问题、候选方案、固定源码 SHA 与路径、已验证行为、局限、依赖、许可证、取舍、复用或自研结论、测试计划。DSH 优先原生集成但不绑定核心生命周期；底层通用机制择优复用；经营责任、目标贡献、组合资源和注意力治理由自身产品需求驱动。没有源码证据则标为假设，不得以 README 推断实现细节。任何引入代码须经许可证审查并记录来源。

历史研究在 research/ 中保留；研究记录不是新规范的替代品。

## v2：机制选型与证据等级
E0 候选（未读源码）；E1 静态文件/函数证据；E2 可复现实验；E3 通过本项目契约测试。复用批准要求固定 SHA、LICENSE/NOTICE、依赖、隔离风险和 E2/E3 证据。
DSH E1：8c32a9d 的 src/core/engine.ts, intake.ts, evals.ts, tickets.ts, ports.ts、src/app/effects.ts, store.ts、src/executor/dsh.ts 支持事务入口、事件去重、授权/上下文分离、持久副作用与 ticket/session 分离设计；不直接继承其 trigger-centric 目标模型、Cordis 生命周期或恢复提示作为确定性保障。
Paperclip E1（部分）：629281b 的 server/src/services/budget-reservations.ts 中 recheckRunBudgetReservationInTransaction 支持最终 dispatch 前重检；budget-admission-controls.ts 支持权限与预算并发门禁；packages/adapters/{codex-local,claude-local}/src/server/execute.ts 显示大量内部依赖，优先评估解析、错误分类、参数构造而非复制整套。未完整验证 heartbeat 调用链。
Multica、Orca、Octop 暂 E0：分别研究 daemon/remote worker、dispatch/workspace、ACP/always-on/channel/memory，待固定 SHA 与实际函数证据。不得假定能力、许可或直接复用。Anthropic Always-on Agent 文章为非源码参考候选，待核验原文及适用边界。
本轮不引入任何第三方代码；机制决策以独立产品需求为主，源码参考充分性仍是待关闭的 Review 项。

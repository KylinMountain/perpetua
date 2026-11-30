# P0.5 DSH 集成实验

- 上游 Super Agent 固定在 [8c32a9d](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/8c32a9dc5d72c033816c6a8110b37f40cf94fba4)。已用 Node 24.22.3 安装其冻结依赖。类型检查、构建通过；1197 个上游测试中 1196 通过。飞书 Consumer 的 malformed line 健康状态用例失败，单独复跑仍可复现。此失败发生在上游原始 checkout。
- 独立 DSH CLI 使用 `@deepseek-ai/dsh@0.2.1-alpha.2`。实测 headless 可从 stdin 接收 prompt，stdout 发出 JSON 会话和 turn 事件。空凭据配置返回 `MISSING_CREDENTIAL`。
- Perpetual daemon 用经授权的任务启动真实 CLI。模拟提供方要求 DSH 调用真实 `write` 工具，随后确认工具结果并结束。验收同时检查文件、SHA-256、终态和审计。模拟层只回答模型协议，证据文件由 DSH 写入。
- 操作者取消或超时会尝试终止子进程。中断后保留工作区占用和预算，待核对。真实 DSH 模拟提供方挂起测试已验证取消后保留会话与预算，重启 worker 后暂停重放；另有进程崩溃和 lease 测试。真实 DSH 在正式环境中的中断会话恢复仍待验证。

## Cordis 插件与原 Super Agent Bundle

- Perpetual 通过独立的回环 HTTP 接口接收 DSH 提案并返回状态。桥使用单项目专用令牌，只公开它提交的事件。重复投递回到原任务，载荷变更的重复事件返回冲突。审批和执行由 daemon 与操作者控制。
- 用真实 DSH headless 和本地模拟模型调用新注册的两个工具。一次提案、一次重投、一次查询产生一个待审批任务。验证过程调用真实 DSH 工具注册和派发。
- 将固定提交的原 Super Agent Bundle 安装到 DSH Web profile，和桥同时加载。验证原 orchestrator 状态 API 和新工具注册都就绪。停止原 DSH 进程后，仍能向 Perpetual 提交提案，审批并完成本地工作。
- 原 Bundle 的 orchestrator、worker 自带工具限制，本实验保留这些限制。桥可供适用的 DSH 会话使用。原 Ticket 到 Perpetual Task 的自动交接、真实渠道事件和正式模型环境属于后续验收。

安装和复跑说明见 [运行手册](../operations.md#dsh-cordis-桥)。

# P0.5 DSH 集成实验

- 上游 Super Agent 固定在 [8c32a9d](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/8c32a9dc5d72c033816c6a8110b37f40cf94fba4)。已用 Node 24.22.3 安装其冻结依赖。类型检查、构建通过；1197 个上游测试中 1196 通过。飞书 Consumer 的 malformed line 健康状态用例失败，单独复跑仍可复现。此失败发生在上游原始 checkout。
- 独立 DSH CLI 使用 `@deepseek-ai/dsh@0.2.1-alpha.2`。实测 headless 可从 stdin 接收 prompt，stdout 发出 JSON 会话和 turn 事件。空凭据配置返回 `MISSING_CREDENTIAL`。
- Perpetual daemon 用经授权的任务启动真实 CLI。模拟提供方要求 DSH 调用真实 `write` 工具，随后确认工具结果并结束。验收同时检查文件、SHA-256、终态和审计。模拟层只回答模型协议，证据文件由 DSH 写入。
- 操作者取消或超时会尝试终止子进程。中断后保留工作区占用和预算，待核对。核心使用进程崩溃和 lease 测试来验证不盲目重放。真实 DSH 的远端会话恢复和原 Super Agent Bundle 内嵌仍待验证。

CLI adapter 有清晰的部署与进程生命周期边界，作为当前接入。后续若需要复用 DSH 的宿主端 UI 或插件服务，再评估 Cordis Bundle 与 daemon 的双向命令协议。

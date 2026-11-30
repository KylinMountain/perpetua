# P3 多执行器和重试

将 `PERPETUAL_CODEX_BIN`、`PERPETUAL_CLAUDE_BIN` 或 `PERPETUAL_ACP_BIN` 指向操作者配置的绝对可执行文件路径。CLI 使用 `codex`、`claude`、`acp` 标识。手工提交仍需逐任务或逐计划审批，自动规划可使用[目标授权](always-on-delivery-plan.md#standing-authorization-for-a-goal)。

| 执行器 | 入口 |
|---|---|
| Codex | 非交互 CLI，使用 workspace-write，记录 thread ID |
| Claude Code | 非交互 CLI，使用 dontAsk，工具权限由操作者配置 |
| ACP | v1 stdio，记录 session ID；外部权限请求返回取消 |
| Codex ACP | `codex-acp`，通过 `PERPETUAL_CODEX_ACP_BIN` 指向 [codex-acp](https://github.com/agentclientprotocol/codex-acp) 的绝对可执行路径 |
| Claude ACP | `claude-acp`，通过 `PERPETUAL_CLAUDE_ACP_BIN` 指向 [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) 的绝对可执行路径 |

使用 JSON 任务的 `adapter` 字段选择后端。可以同时配置两个 ACP 后端，现有 `codex` 和 `claude` 任务仍使用各自的 CLI。安装和认证由操作者在 daemon 外完成。ACP 启动会话时使用项目工作区，权限请求返回取消，运行隔离由所配置的执行环境提供。

跨执行器重试用 `retry OLD_ID NEW_ID ADAPTER RESERVE_UNITS`。系统保留上一次 dispatch 和审计，替换工作计划的待完成依赖，并要求审批新的任务。状态为 `unknown` 的运行须先经操作者核对。已经生成的证据文件由操作者核对后处理。

本地模拟提供方验证了真实 Claude Code 和 DSH ACP；跨执行器用例验证 Codex 失败后 ACP 接手，后继任务继续。P3 验证容器拒绝 bwrap 创建网络命名空间，Codex 的真实模型执行及恢复仍待验证。

ACP v1 使用官方 TypeScript SDK 处理 stdio、JSON-RPC、会话建立、提示、权限请求与取消。Perpetual 管理子进程、工作区、任务记录和用量预留。取消后保留状态不明的运行供核对。此接入不声明客户端文件系统或终端能力。

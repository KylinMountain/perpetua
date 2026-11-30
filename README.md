# Perpetual

面向个人与小团队的常驻 Agent 运行时。通过独立进程运行已授权任务，持久化运行状态、预算和审计记录，独立核验产物。

## 本地运行

需要 Node.js 24+、pnpm 11.25.0。

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm start --help
```

可先跑不需模型凭据的 [端到端示例](docs/operations.md#无模型示例)。[运行手册](docs/operations.md)覆盖真实 adapter、预算口径、故障恢复、状态面板与服务安装。

## 进度

[路线图与验收状态](docs/08-roadmap.md) · [架构](docs/03-architecture.md) · [治理](docs/05-governance.md) · [Runtime](docs/06-runtime.md) · [Adapters](docs/07-agent-adapters.md) · [技术决策](docs/adr/001-stack.md)

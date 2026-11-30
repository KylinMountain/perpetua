# 路线图

## P0 验收

| 子项 | 交付 |
|---|---|
| P0.1 DSH | [源码、许可及调用链审计](research/dsh.md) |
| P0.2 Paperclip | [事件唤醒、执行前复核、预算与 adapter 审计](research/paperclip.md) |
| P0.3 Always-On | [持久事件、定时器和恢复设计](research/always-on.md) |
| P0.4 复用 | [复用边界](research/reuse.md)与 [技术决策](adr/001-stack.md) |
| P0.5 DSH 集成 | [真实 CLI、Cordis 桥与原 Bundle 同载实验](research/dsh-integration.md) |
| P0.6 工程初始化 | [验证分支的 TypeScript、pnpm 工作区和 CI](https://github.com/KylinMountain/perpetual/tree/8cb43934e1d1e6cbb020b7cc43d7774be21217cc) |

P0 的设计和实验结论在本分支归档。可运行的实验、工程初始化及其后续功能保存在上述固定提交，供 P1–P5 分阶段合入。

## 后续验收

| 阶段 | 目标 |
|---|---|
| P1 | [运行内核与验收](p1-core.md)。SQLite WAL、确定性审批、事件去重、预算预留、Fake adapter、证据校验及故障恢复。 |
| P2 | [真实 DSH 执行、目标规划与 Cordis 接入](p2-dsh.md)已通过模拟提供方验证。正式模型、原 Ticket 交接与工程测试证据待验。 |
| P3 | [Codex、Claude、ACP 与跨执行器重试](p3-adapters.md)。Claude Code 和 DSH ACP 已通过本地模型模拟，真实 Codex 执行仍待验。 |
| P4 | [多项目、组合预算、用量凭据与周期报告](p4-portfolio.md)。外部账单自动同步与通知渠道待接。 |
| P5 | [Web、桌面与远程运维](p5-desktop.md)。Linux 安装及升级已有验收，macOS 和 Windows 原生编译纳入 CI，安装及升级仍待验。 |

P1–P5 首版及剩余验收见 [实现草稿 PR](https://github.com/KylinMountain/perpetual/pull/1)。

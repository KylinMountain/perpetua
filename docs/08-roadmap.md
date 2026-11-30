# 路线图

| 阶段 | 当前交付 | 验收状态 |
|---|---|---|
| P0 | [DSH 源码](research/dsh.md)、[Paperclip 源码](research/paperclip.md)、[Always-On](research/always-on.md)、[复用决策](research/reuse.md)、[DSH 实验](research/dsh-integration.md)、TypeScript 工程 | 已完成静态分析及 headless 实验。原 Super Agent Bundle 内嵌实验待做。 |
| P1 | SQLite WAL、事件去重、计划与授权、证据门槛、预留、Fake adapter | 本地通过，覆盖并发领取、崩溃、重复投递、权限失效和预算竞争。 |
| P2 | 计划依赖、真实 DSH CLI、会话记录、无人值守执行与证据验收 | 真实 CLI 加本地模拟提供方通过。正式模型及自动生成目标计划待验证。 |
| P3 | Codex、Claude、ACP v1 入口；故障核对和跨 adapter 重试 | 通过可复跑的 Codex 失败模拟 → ACP 协议 fixture → 依赖任务恢复。真实 Codex、Claude 和生产 ACP 的联合执行待验。 |
| P4 | 多项目、共享工作区互斥、组合预算、周期报告 | 本地验证抢占、组合预算及报告重启恢复。用量账单同步与外部通知聚合留待实现。 |
| P5 | 浏览器面板、CLI 安装、SSH 运维、systemd 服务模板、Tauri 壳 | Web 与 daemon 生命周期已验证。Tauri 源码待在具备 Rust 和系统 WebView 的环境编译，桌面安装与升级待验。 |

每项测试与运行方式见 [运行手册](operations.md)。

# 路线图

| 阶段 | 当前交付 | 验收状态 |
|---|---|---|
| P0 | [DSH 源码](research/dsh.md)、[Paperclip 源码](research/paperclip.md)、[Always-On](research/always-on.md)、[复用决策](research/reuse.md)、[DSH 实验](research/dsh-integration.md)、TypeScript 工程 | P0.1–P0.6 的研究、工程初始化与集成实验通过。原 Super Agent Bundle 与桥同载通过，Ticket 流程交接留在 P2。 |
| P1 | SQLite WAL、事件去重、计划与授权、证据门槛、预留、Fake adapter | 本地通过，覆盖并发领取、崩溃、重复投递、权限失效和预算竞争。 |
| P2 | 模型提议计划、计划级审批、真实 DSH CLI、会话记录、无人值守执行与证据验收 | 真实 CLI 和计划生成均通过本地提供方模拟验收。正式模型、原 Super Agent Ticket 自动交接、工程任务的测试结果验收待推进。 |
| P3 | Codex、Claude、ACP v1 入口；故障核对和跨 adapter 重试 | 跨 adapter 重试通过。Claude Code 与 DSH ACP 的真实二进制均用本地模型协议验收。Codex 验证了参数与模拟失败恢复；当前本地容器禁止 bwrap 网络命名空间，完整 Codex 运行和正式模型待验。 |
| P4 | 多项目、共享工作区互斥、组合预算、待处理汇总、周期报告 | 本地验证抢占、组合预算及报告重启恢复。用量账单同步与外部通知聚合留待实现。 |
| P5 | 浏览器面板、CLI 安装、SSH 运维、systemd 服务模板、Tauri 壳 | Chromium 验证了面板及关闭后继续执行。CLI 打包、安装、重装和数据库迁移通过。Linux Tauri 首轮编译通过；PR 的原生检查覆盖 Debian 安装、升级与退出桌面后 daemon 存活。macOS/Windows 安装待验。 |

## P0 验收明细

| 子项 | 证据 |
|---|---|
| P0.1 DSH | 固定提交、调用链、源码许可和运行依赖，见 [DSH 源码审计](research/dsh.md) |
| P0.2 Paperclip | 固定提交、唤醒、预算预留和调度边界，见 [Paperclip 审计](research/paperclip.md) |
| P0.3 Always-On | 持久事件、定时器与运行恢复的落地设计，见 [Always-On 调研](research/always-on.md) |
| P0.4 复用 | 选定进程与协议边界、SQLite 和前端路径，见 [复用决策](research/reuse.md) 与 [ADR-001](adr/001-stack.md) |
| P0.5 集成实验 | 真实 DSH headless 双向调用、原 Bundle 同载、关闭 DSH 后 daemon 完成工作，见 [集成实验](research/dsh-integration.md) |
| P0.6 工程初始化 | Node 24、pnpm 锁文件、TypeScript 编译与 CI |

每项测试与运行方式见 [运行手册](operations.md)。

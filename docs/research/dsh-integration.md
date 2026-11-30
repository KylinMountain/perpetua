# P0.5 DSH 集成实验

实验代码和测试固定于 [8cb4393](https://github.com/KylinMountain/perpetual/tree/8cb43934e1d1e6cbb020b7cc43d7774be21217cc)，运行时检查见 [GitHub Actions](https://github.com/KylinMountain/perpetual/actions/runs/46349457119/job/141619367885)。

| 验收项 | 结果 |
|---|---|
| upstream 基线 | Super Agent 固定在 [8c32a9d](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/8c32a9dc5d72c033816c6a8110b37f40cf94fba4)，CLI 使用 `@deepseek-ai/dsh@0.2.1-alpha.2`。上游类型检查及构建通过。1197 个上游测试中 1196 通过，飞书 malformed line 健康状态用例失败且可复现。 |
| 独立 daemon | 真实 DSH headless 使用本地模拟模型写出文件，Perpetual 校验 SHA-256。启动独立 daemon 及进程退出后的行为均有测试。 |
| Cordis 集成 | 真实 DSH 会话通过桥提交提案及查询状态。专用令牌限制在一个项目，重复事件复用任务，变更载荷的重投返回冲突。操作者审批后才执行。 |
| 原 Bundle 同载 | 固定版本的 Super Agent Bundle 与桥在同一 DSH Web profile 启动。原状态 API 与桥的工具注册均已验证。退出 DSH 后 Perpetual 仍能处理已审批任务。 |
| 取消与恢复 | 停止一条仍在等待提供方的真实 DSH turn 后，会话与预算保留，新执行进程跳过状态不明的任务。 |

原 Super Agent 的会话权限边界保留。其 Ticket 到 Perpetual Task 的自动交接、正式模型与外部渠道验收属于后续运行阶段。项目采用独立 daemon 管理审批、预算和证据，DSH CLI 执行任务，Cordis 桥提交提案和返回状态。

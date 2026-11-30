# P0.2 Paperclip 源码审计

审计固定在 [629281b](https://github.com/paperclipai/paperclip/tree/629281b1e8a4bae014d682a99aa6cd790508414d)。根许可证为 MIT，版权归 Paperclip AI（2025）。本次查阅源码和协议，未运行其 PostgreSQL 集成套件或引入源码。

| 边界 | 核对结果 | Perpetual 决定 |
|---|---|---|
| 唤醒 | `heartbeat.ts` 的 `enqueueWakeup` 委托统一队列。运行前 issue checkout 检查任务归属。 | 写入持久 inbox，再由 worker 领取；调度器不直接调用 adapter。 |
| 预算 | `budget-reservations.ts` 的 `reserveRunBudget` 锁定账务控制、run 及恢复归属，将已用额和未结算预留计入限额。唯一 run 预留记录阻止重复启动。 | 用 SQLite 写事务实现项目和组合预算；按 dispatch 预留，未知结果保留额度，结算与终态原子提交。 |
| 执行前复核 | `heartbeat.ts` 的 `dispatchResolvedInteractionContinuationWithAtomicGate` 先预留、再检查所有权和运行状态，提交后才进 adapter。未进入 dispatch 的账务回收另有持久标记。 | 在开始前复核策略、授权和领取版本，外部 I/O 结束后再结算；崩溃跨越外部边界时标为未知。 |
| Adapter | `packages/adapter-utils/src/types.ts` 将运行上下文、会话信息、日志回调、用量和终态分开；生产适配器需要 Paperclip 环境、身份、工作区等上下文。 | 借鉴类型边界，独立实现协议和 adapter，保持依赖方向由 daemon 指向接口。 |

P1 验收覆盖并发预算竞争、重复事件、领取后授权变化、未知结果和跨重启恢复。源文件入口见 [heartbeat](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/server/src/services/heartbeat.ts)、[预算预留](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/server/src/services/budget-reservations.ts)、[adapter 类型](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/packages/adapter-utils/src/types.ts)。

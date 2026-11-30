# Runtime

持久 inbox/outbox，事件带 source、event_id、correlation_id、时间戳与 payload。唯一键去重。状态更新和 outbox 同事务提交；外部投递采用至少一次语义，消费者幂等。

Scheduler 持久化 next_wakeup_at；支持 webhook、timer、user、worker result。领取任务使用 lease 与 fencing token，过期后先核对外部执行状态。崩溃恢复不得盲目重复非幂等副作用。

独立 daemon 生命周期，不依赖桌面窗口或 DSH Session。日志结构化并关联 project/task/dispatch；敏感凭据脱敏。支持暂停、取消、超时、退避、死信与人工恢复。

测试：重复投递、进程崩溃、过期 lease、预算并发竞争、未知执行结果。

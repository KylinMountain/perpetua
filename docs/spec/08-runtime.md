# 08 Always-on Runtime
## 持久事件
Event envelope: eventId, source, type, projectId?, occurredAt, receivedAt, correlationId, causationId?, schemaVersion, payload。Inbox 唯一键(source,eventId)；同事务写入业务变更和 outbox；重复载荷不重复变更，冲突载荷隔离。投递至少一次，消费者按幂等键处理；不承诺外部 exactly-once。
## Scheduler
持久化 wakeup(projectId,reason,dueAt,generation)。事件通知仅作加速，周期扫描兜底。单项目经营轮次串行，不同项目独立并发；计划 generation CAS 防止迟到结果覆盖新状态。虚拟时钟用于测试。
## Execution
Dispatch claim 原子生成 lease owner/epoch/expiresAt；续租验证 epoch；失效 worker 的回调不能更新权威状态。领取、预留、启动前门禁、结果、验收、结算各有持久记录。数据库事务之外执行外部动作。外部动作尽可能携带稳定操作 ID；无法确认时标 unknown 并阻断盲目重放。
## Recovery
daemon 启动先核验 schema、恢复未投递事件和未到期 wakeup、核对在途 dispatch/session、预算敞口及待审批事项，再开放调度。未知外部结果通过 Adapter reconcile 获取证据；无法核对则安全阻塞该动作。重试有分类、上限与退避，永久失败或超限进入 dead letter，保留人工恢复入口。
## 服务生命周期
独立后台进程，锁定数据目录，支持优雅停止、信号退出和 OS 进程管理；UI 关闭不影响 daemon。健康状态覆盖 scheduler、DB、adapter、队列、最后成功轮次；日志含 correlationId，不含凭据。备份与恢复必须验证一致性；不能用简单复制 WAL 中的主文件代替正确备份。

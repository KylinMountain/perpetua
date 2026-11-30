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

## v2：三层生命周期与认知运行
Employee 长期存在，OperatingCycle 为一次经营轮次，Session 为可替换计算上下文。Cycle 记录 checkpoint、输入事件集合、snapshotVersion、generation、step、deadline、remainingBudget、waitCondition。状态 queued→running→waiting/completed/failed；新一代 supersede 旧代，旧结果只存历史证据。Session 由 cycle/dispatch 引用；中断时保存上下文指针、消费游标、未决工具操作与剩余资源，恢复时重建事实快照并重新裁决；不保证模型内部思维可恢复。
同项目事件通过持久 dirty generation 合并，不丢 causation；正在执行时新事件安排下一轮。Owner 撤权、紧急停止优先于普通事件，不等待模型轮次结束。等待批准释放 worker 槽位，依赖满足触发重新调度。定时器记录 dueAt 和条件版本；时钟跳跃后补偿到期承诺，周期事件按窗口去重，不无上限补跑。
Context budget：载入当前章程/目标/有效策略/责任摘要/近期事件，再按需检索证据；长历史压缩成可追溯摘要，不丢原始证据、未决承诺与批准状态。项目切换清理无关上下文；禁止跨项目凭据泄露。后台 consolidation/dreaming 是单独受预算约束的工作类型，不承担权威状态更新。通知经聚合 outbox，投递失败不影响业务结果。
Source/Observer 详细契约见 15-observation.md。

## v4：节点运行与故障恢复
Node Registry 保存认证身份、能力版本、心跳和健康快照；Scheduler 将 node placement 纳入统一 admission。LocalNode 与 RemoteNode 使用同一 Dispatch/lease/事件契约。远端默认主动建立出站加密连接或长轮询，无需暴露任意入站管理端口；节点本地 spool 保存事件与产物清单，ACK 后清理。
节点离线停止新派发；租约过期将运行结果标为 unknown 并启动核对，而非立刻判定失败并重复外部操作。失联 worker 必须停止新副作用，不能自行延长租约；迟到事件可作历史证据但不能覆盖新 generation。控制端离线时暂停全局新调度；节点按截止期限和授权安全停止，恢复后重新认证与对账。单写者控制端恢复须防止双主；SQLite 不通过网络文件共享实现 HA。详见 23-distributed-execution.md。

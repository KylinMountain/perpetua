# 06 Always-On Runtime
Employee 生命周期长期；OperatingCycle 经营轮次；Session 有界上下文；Dispatch 唯一执行尝试状态。daemon 独立 UI，单数据目录写锁；优雅退出、OS 进程管理、健康、备份恢复。无后台运行证据不得声称 Always-On。
Event envelope: eventId/source/type/projectId/occurredAt/receivedAt/correlationId/causationId/schemaVersion/payload。Inbox(source,eventId) 唯一；业务变更、游标、outbox 与 wakeup 原子；相同 ID 不同摘要隔离。至少一次投递、消费者幂等，不承诺外部 exactly-once。通知仅加速，持久 due scan 兜底。
Scheduler: wakeup responsibilityId/reason/dueAt/generation/conditionVersion，合并同责任事件但保留 causation；新事件安排下一轮。按项目串行经营、独立项目并发；高优先级撤权/停止不等待模型。每步 checkpoint、snapshot、预算、截止；迟到 cycle CAS 拒绝。审批等待释放 worker 槽；依赖解除再唤醒；周期补偿按窗口去重，不无限追跑。每项 active 责任有下一次复查、在途行动、可观察依赖或明确停止理由。
本机规划器异常或提议无效时，项目在 5 秒和 30 秒后各重试一次。连续三次失败后停止自动调用并保留审计记录。已批准的测量和承诺窗口仍由同一调度器处理，其他项目继续运行。Owner 可显式恢复规划，修订目标或章程也会重新开启规划。有效的等待裁决会清除此前的失败计数。
规划请求默认截止时间为 20 秒，领取租约为 30 秒。Runtime 将截止和关停信号传给规划器，超时后释放当前轮次，进入原有退避流程，并在审计中记录 `cause: deadline`。忽略取消的规划器返回的迟到提议会被丢弃。关停保留中断的领取供启动时恢复，关停本身不计入失败次数。
Dispatch claim 由控制面产生 lease 与 fencing token，外部调用不在事务内，失败分类、限次退避及 dead letter。节点离线、超时、未知外部结果按 23 核对，不能盲目重派或全释放。Session 中断保存 cursor/contextRef、未决 intent 和剩余预算，恢复重建事实与授权，不保证内部思维可恢复。上下文先注入当前责任/授权/承诺，再按需检索；压缩保留来源与未决状态；跨项目隔离。Dreaming 为低优先级、受预算约束的普通工作。
启动恢复：验证 schema、唯一控制端与 incarnation，扫描 pending inbox/outbox/wakeup、claims、预算敞口与审批；reconcile 未决外部动作后按风险解封新调度。SQLite 一致备份及 artifact manifest，非复制活跃 DB 主文件。控制端灾难恢复按 23 新 incarnation；无 HA 自动接管承诺。日志 correlationId，秘密脱敏；队列、last successful cycle、source freshness、node health 可观察。

## 员工工作区与任务会话的目标契约

按 [28](28-workspaces-and-sessions.md) 关联员工个人空间、项目工作区、任务和后端会话；当前落地程度见 [27](27-team-implementation.md)。每次启动或续接先读取原工单、实际工作目录和会话归属，再校验成员状态、项目授权、有效上下文、版本与剩余预算。发现原生会话丢失、目录迁移或工具更换时，先核对旧执行，再决定续接或以持久事实创建后继会话。旧执行结果未知时不因找不到会话而重新派发。

会话创建与关联纳入既有持久执行意图和回执；崩溃后按原意图核对，不因重启另开重复执行。同一原生会话同时至多一个写入者。更换员工、项目、审查职责或缩小上下文授权范围时创建独立上下文；会话保留的旧文本无法靠追加提示撤回，受影响的后续执行须重建上下文。到期预算、停止决定和未兑现承诺不因换会话重置。

持久研究材料、稿件及验收证据完成保存并登记摘要后，才允许清理相应 scratch；临时目录清理、原生会话保留和业务记录保留分别处理。会话关闭不等于工单验收，历史可读不等于允许恢复执行；恢复仍经原有调度与治理入口。

## 工单何时唤醒后台

研发、研究、按需选题、写稿／审稿和草稿箱处理复用现有 daemon observer 与各部门的持久队列。入列、审核或授权推进、以及已知的尝试和会话结清，提交后会立即唤醒这些 observer；回滚不会通知。通知只是一条可合并、可丢失的本机信号，不是一张新工单，也不允许执行器绕过原有领取、权限、额度或资源闸门。后台有空位才领取；Worker 没启动时仍按等待状态显示，不因唤醒就显示在做。

启动会扫描现有队列；空闲时休眠。默认每 5 秒兜底扫描一次，过期重试和暂时只有外部线索的回执仍走现有核对规则。仅在隔离验收中可用 `PERPETUA_WORK_RESCAN_MS=0` 关掉这些 observer 的空闲兜底，以检验提交和处理结束后的唤醒；这不是运行配置，关掉后，没有通知的延时工作无法仅凭时钟自动推进。现有定期巡检和日报的时钟入口不变。

工单板和单张工单状态查询对研发的当前精确尝试区分本地启动登记与执行：已有启动意图而没有适配器开工记录时显示「已登记启动，等执行器确认」。原生会话 ID 的登记不单独证明已经开工。此读模型尚未把 DSH Desktop 的首个真实模型回合事件列为独立状态；不会用这条展示规则改动旧回执、尝试或工单时间线。

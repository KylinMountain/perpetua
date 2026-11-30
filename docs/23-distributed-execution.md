# 23 Distributed Execution — 单控制面、多执行节点
## 架构决策
首版 TypeScript 模块化 daemon + LocalNode，SQLite 权威单写者。远程节点逐步接入，不引入 Kubernetes、etcd、共享网络 SQLite 或自动多主。Node Agent 首版可用 TypeScript；Go/Rust 仅在打包、系统隔离或资源开销证据支持时考虑。平台/网络/认证实现需 ADR 与实验。
## 节点协议
Node Agent 主动连接受认证加密端点，默认出站连接；控制面授予一次性短时 enrollment 凭证，绑定预期资产，交换独立节点身份；建议 mTLS 或等价可轮换机制，具体实现待安全评审。普通 token 不得替代 Owner 授权。消息 envelope: protocolVersion, messageId, nodeId, identityVersion, dispatchId?, attempt?, epoch?, sequence?, timestamp, payloadDigest。身份由连接验证，拒绝重放与跨节点引用；服务端限制消息大小、时间窗口和频率。
接口：enroll, heartbeat, reportCapabilities, poll/claim, renewLease, reportEvents, uploadArtifact, reconcile, acknowledgeCancel。heartbeat 默认建议 15s、连续 3 次缺失标 stale/offline（可配置，非硬实时保证）；能力过期不接新任务。节点状态 ready/draining/offline/quarantined/revoked；节点只读自身任务和资源范围。
## 联合放置
PlacementRequest: projectId, dispatchId, attempt, requiredOS/arch, tools/version constraints, cpu/memory/disk/gpu, isolation, network, data residency, requiredAdapter/modelAccount, deadline, upperCost。过滤未认证、非 ready、能力陈旧、不满足项目/安全/数据/工具/预算节点；对可行组合按 Owner priority、容量、数据本地性、成本、等待 aging、稳定 ID 排序。原子 reserve 节点容量+资源预算+placement+dispatch；claim 校验版本并生成 epoch。真实容量与预留量不同，超卖默认禁止，资源实际限制取决于 OS 能力，无法 enforce 则拒绝相应任务。
## 生命周期
queued→reserved→claimed→running→succeeded/failed/cancelled/unknown。lease 由控制端签发，建议 60s 有效、20s 续租（可配置）；实际时钟偏差/网络超时通过保守本地单调截止控制。renew 必须核对节点、attempt、epoch、策略和撤权；无权自行延期。启动前再次校验。控制端 ACK 表示事件持久化，不等于任务验收。节点 spool 保存有界加密事件、日志游标及 artifact manifest，重复传输以 messageId/sequence 去重。
## 分区与恢复
失联：节点不接新任务、停止新增受控副作用，在本地租约期限前尽可能停止任务/子进程；控制端不把掉线等同完成或失败。租约失效后状态 unknown，隔离原节点，要求 reconcile 外部状态、进程及产物。旧 epoch 回调只可作为证据；不能提交权威状态或重复扣费。新 attempt 仅在确定原动作无副作用、外部幂等支持或 Owner 明确接受风险后创建。租约不能消除已经发生的外部副作用，未知必须显式保留。
控制端停机：暂停新调度；已有任务按租约/安全策略停止。恢复前核对备份、唯一控制端、节点身份、在途 attempt、预算与外部状态；防双主需要明确停用旧控制端及撤销旧身份，不能仅复制 DB 自动接管。未来 HA 另行设计 consensus/fencing，不在首版承诺。
## 工作空间与产物
按 projectId/dispatchId 创建隔离工作区，记录 base revision、环境版本、权限和挂载。源代码与输入按允许方式同步（git/内容寻址包），不暴露 Owner 整个 home。Artifact manifest 含 digest、size、mediaType、relativePath、producer、provenance；控制端校验路径穿越、大小、哈希及秘密泄露，采用断点/幂等上传；只有 verified artifact 可供独立验收。清理限授权临时目录，未知执行保留现场。远端不直接访问主数据库或其他项目文件。
## 权限与操作
身份认证、节点可信、项目 scope、任务 mandate、实际 action authorization 分别检查。Node Agent 最小权限；受控 action broker 管理云 API/SSH/生产部署等，拒绝任意高权限 shell。秘密短期、范围限定、可撤销；日志脱敏。撤销/排空/隔离由 Owner 或授权治理命令触发，取消并核对在途，禁止自恢复信任。
## 验证计划
FakeNode 覆盖重复/迟到/失联/容量争用/失效 lease/时钟偏差/上传失败。真实试点先单机 LocalNode，再一台受控 Linux 远程节点，通过 A40–A51 及隔离测试，之后扩展 macOS/云端。未验证隔离、恢复、身份轮换前不承载生产或秘密任务。节点与云平台实际能力需源码与实验依据，不以协议草案宣称已经可用。

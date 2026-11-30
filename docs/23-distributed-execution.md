# 23 单控制面、多节点执行协议
首版 TypeScript daemon + LocalNode，同一权威 SQLite 单写者；远端按阶段开放。无 Kubernetes/etcd、网络共享 SQLite、自动 HA。Go/Rust node agent 仅凭打包/隔离证据评估。
## 身份、消息、fencing
Node 主动出站加密连接（建议 mTLS 或等价可轮换机制，实际 ADR/安全测试）；一次性短时 enrollment 绑定预期资产，兑换独立 node identity。接口 enroll/heartbeat/reportCapabilities/poll/claim/renewLease/reportEvents/uploadArtifact/reconcile/acknowledgeCancel。Envelope: protocolVersion,messageId,authenticated nodeId,identityVersion,incarnation,dispatchId,attempt,epoch,sequence,timestamp,payloadDigest（适用字段）；校验作用域、限流、大小、重放。event 唯一键按 incarnation,node,identity,dispatch,attempt,sequence，摘要冲突隔离；ACK 仅代表持久入库。节点 spool 有界加密，事件及已验证上传凭据分别 ACK 后清理。
ControlPlaneIncarnation 为不可复用随机高熵世代标识，灾难恢复从备份启动时重新生成，不依赖备份内自增值；fencing token=(incarnation,nodeIdentityVersion,dispatchId,attempt,leaseEpoch)，服务端只接受当前 incarnation 与精确 ownership。普通进程重启若权威存储连续且单写锁有效可保留 incarnation，恢复仍核对。灾难恢复必须先停用/隔离旧控制端及撤销旧 broker/节点身份/可撤销外部凭据，建立新 incarnation，重新登记或轮换节点身份，旧 lease/approval consumption 不可复用；从外部回执及账单核对备份缺失的 intent/费用/发布后才解封相关工作。若旧控制端无法确认隔离或外部回执不可恢复，受影响资源保持冻结，不能宣称自动防双主。新世代不是可跨外部系统强制执行的全局递增 token。
## 调度、租约、离线
Placement 仅 hold/release_pending/released，Dispatch 是唯一运行状态（04），claim 原子产生 epoch；不复制 placement 的运行状态。Broker 联合匹配要求（11），node ready、capability fresh、信任/数据/隔离、版本、资源、模型账号均合格才预留。建议 heartbeat 15s、连续3次缺失标陈旧，lease 60s/续租20s；可配置，非硬实时保证。保守本地单调截止扣除网络延迟/时钟不确定性；renew 查 incarnation、node、attempt、epoch、policy/grant、取消。无授权或无法核验不续租。
失联不接新任务；仅允许已经授权且隔离、无外部副作用的本地计算至保守截止，外部敏感写须在线逐次经可信 broker；停止新网络/秘密访问并取消相关进程。实际停止非保证，控制端到期标 unknown，风险范围隔离并核对进程、写入、外部回执、账单和产物。旧世代/epoch 回调仅历史证据，不更新权威状态或重复结算；经可信核对可追加结算/更正。仅在原动作无副作用或幂等性证明成立时新 attempt；Owner 接受风险的例外须具体记录、不得绕过禁止规则或安全隔离。按 11 逐资源释放，不将 lease 到期等同释放。控制端离线暂停新全局调度。
## 环境、产物、安全
项目/dispatch 独立工作区与 base revision，输入授权 git/内容寻址同步，不共享整个 home。manifest digest,size,mediaType,relativePath,producer,provenance；防路径穿越、超限、秘密泄露，分块幂等上传，校验 hash 后 verified；仅授权项目读取。校验完整性不等于验收。未知保留现场。远端无主 DB 权限。
控制面 Action Broker 持外部写凭据；节点 Reference Monitor 强制 OS/容器、网络、文件、进程及凭据范围。默认低权限，不信任宿主 root；不可信节点无私有源码/秘密/生产任务。短期 credential refs、撤销与实际隔离测试为启用前置；不能强制则拒绝相应任务。任何节点状态或标签不是授权。FakeNode 覆盖分区、旧备份、重复/晚到、容量、时钟、上传、越权；实际远端先受控 Linux，再 macOS/云，未通过安全核验不承载生产。

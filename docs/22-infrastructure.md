# 22 基础设施资产与持续运维
Owner 登记自有或明确授权 Mac mini、内网 Linux、云主机、GPU、NAS、域名、存储与部署服务。区分 Compute Node、ManagedService、Deployment Target、Storage/Network Asset；资产登记、观察、执行、管理权限分离，不默认把单位设备当个人资源。首版任一合适单机 Control Plane+LocalNode+SQLite；多机单控制面，云部署目标不必有 worker 权限，手机/MacBook 为 Owner 入口。默认不公开控制端。
注册→范围/所有权确认→资源成本账户与 project grants→必要时安装低权限 Node Agent→只读探测→实际能力/隔离契约测试→启用。排空不接新任务，撤销身份/凭据后核对在途并按授权清理；禁止删除用户数据。
## Release / Deployment / Service
Release 是不可变产物 digest、版本、来源和验证；Deployment 关联 service/target/release/previousDeployment、intent、健康标准、回滚方案；生命周期见 04。发布前核对依赖、目标环境、授权、备份/恢复可行性及成本，外部写经 broker；实际健康与版本验证后 CAS 更新 currentDeployment，未知保留旧已知状态并标不确定，核对后处理。回滚是指向已验证 release 的新受授权部署，旧历史保留。ManagedService 记录 desired/observed、endpoint/domain/cert expiry、dependencyRefs、credentialRefs、maintenancePolicy、currentDeployment、health probe、成本，禁止依赖环（或显式声明外部依赖）。不自建 CI/CD，复用外部工具回执。

`local-manifest.v1` 在 daemon 数据目录下切换托管配置清单。验证器独立比较实际清单和按操作 ID 写入的证据，匹配发布内容 SHA-256 后才更新服务指针。`local-manifest-health.v1` 额外要求独立进程的回环健康回执与本次操作、服务、发布和摘要精确相符。旧版本、未就绪和超时均保留未知。未知时该服务暂停接受新部署，保留最近已验证指针及待核对记录。回滚沿用新审批与验收流程。数据库备份保存已引用的验收证据。已应用的清单属于待核对的目标状态。生产进程管理、远程部署和目标灾备仍按后续阶段验证。

本机备份在 daemon 停机锁下同时核对数据库、部署回执与托管清单文件。落地但未验收的清单原样保存，恢复后仍待核对，已验证指针保持历史值。恢复副本中的清单和进程健康按灾备流程重新核验，副本保持冻结。缺失文件保留缺口记录，损坏或无法关联到部署证据的文件使校验失败。

冻结复核会重新检查目标和操作证据、实际运行版本及恢复清单摘要。通过的待核对文件可作为新证据进入后续裁决，历史部署指针保持原值。复核记录与恢复世代绑定，列出未决执行和费用。解除冻结仍需独立确认旧控制端已隔离、外部动作及账本已核对。
## 自主维护
MaintenancePolicy 指定健康检查、容量、备份、恢复演练、凭据/证书、账单、升级、安全期限及阈值；创建普通 Commitment。Runbook 版本冻结，限定资源、动作、前置条件、最大停机/重试、回滚、验收与升级。观察→诊断→裁决→运维→独立验证→复查，沿统一经营循环。低风险已授权恢复自动；生产、覆盖恢复、云购置/销毁、网络扩权需 Owner，闲置仅建议并核对依赖。监控/备份/资源容量受预算（11），不无限阻塞业务。备份 SQLite 一致快照+artifact manifest，加密、保留期与 RPO/RTO 由 Owner 配置，恢复演练核验，不承诺零丢失。节点信任、秘密及故障协议见 05/23。

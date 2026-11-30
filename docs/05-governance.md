# 05 Governance
默认拒绝。Owner 章程与显式 Mandate 是授权来源；模型、外部输入、角色、节点健康均非授权。L0 操作、L1 实现、L2 经营、L3 组合资源可在限定范围委派；L4 战略、L5 高风险不可逆默认 Owner。风险覆盖等级（资金、生产、隐私、数据外传、删除、权限升级、法律/平台风险）；未知风险拒绝或人工裁决。
## 命令裁决
认证 actor→验证 scope/schema/idempotency/版本→检查目标、章程、依赖、策略及风险→校验 approval digest/expiry/consumption→资源预留、Decision、Task/Dispatch/outbox 同事务。allow/deny/needs_approval/defer 有理由码。最终启动与每次敏感副作用重新校验；批准不代表永远有权限。Approval 绑定 canonical command digest、账号/资源、内容/发布版本、policy/charter version、时间及金额。变更使旧批准失效。Owner 沉默不批准。撤权立即拒绝新操作，取消并核对在途，不承诺撤销已经发生的副作用。
## Reference Monitor
控制面 Policy Engine 决定权限，可信 Action Broker 持有外部写凭据并执行受限操作；节点本地 Reference Monitor 强制进程、文件、网络、凭据隔离，Agent 不得直接访问 broker 外的生产/发布凭据。受控 action intent 绑定 incarnation、node identity、dispatch/attempt/epoch、canonical resource/action/digest、mandate/policy/approval、预算及截止，消费与 intent 同事务；外部 I/O 事务外。高风险写操作必须在线逐次裁决，离线不签发也不续签；失联仅允许已授权、无外部副作用且可隔离的本地计算至保守租约截止，不能新访问网络或秘密。运行能力无法强制隔离时拒绝任务，不能把 cwd 或 Prompt 当沙箱。
Node 非 root，远程宿主管理员仍可能绕过隔离；未知/不受信节点不得接触私有源码、敏感数据或生产秘密。OS 差异实际测试；路径/符号链接、子进程、MCP、环境、网络代理、恶意输入、密钥外传纳入攻击测试。短时/范围限定凭据、轮换、撤销；不能撤销的静态凭据不下发远端敏感任务。Broker 保护自身数据库与 credential store；拒绝旧 incarnation。已在途动作保留未知敞口；授权过期不等于操作失败。
## 业务与运维
读指标/反馈与写账号隔离；content.publish/update/withdraw、community.reply、campaign.spend、experiment.change_product 单独授权。禁止刷量、虚假评价、垃圾推广、冒充、规避平台限制、未授权个人数据采集。无合规接口仅提供人工包/回执。实验冻结指标、护栏、成本、停止规则。
infra.observe、node.enroll/drain/revoke、workspace.prepare、service.restart/deploy、backup.create/restore、cloud.resize/purchase/destroy 各自授权。生产部署、覆盖恢复、网络扩权、购买/销毁默认 Owner。限定 runbook，不开放任意 root/SSH。
质量与学习治理：独立证据验收、冻结标准；模型不得自行降低标准、改策略或将经验作为新权限。安全/合规是所有职能横向职责，定期检查权限、许可证、依赖、隐私、凭据及平台规则，严重风险报告。

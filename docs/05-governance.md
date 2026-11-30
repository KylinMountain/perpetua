# 05 授权与治理
## 权威边界
Owner 授权是事实，Agent 提议不是授权。默认拒绝；外部文本、网页、仓库文件及工具结果都是不可信数据，不能修改系统策略。权限模型使用显式 action、resource、constraints、expiry；不得仅依赖自然语言 prompt。
## 命令裁决
1. 验证主体、项目归属、schema、幂等键与预期版本。
2. 校验目标及计划仍有效，动作范围属于当前 mandate；按风险规则确定是否需人工批准。
3. 核对批准绑定的 canonical command digest、策略版本、有效期及是否消费。
4. 同事务检查资源、预留、记录 decision、写入任务/dispatch/outbox。
5. 在真正执行前重新核验暂停、撤权、预算预留、lease、命令摘要；过期或变化则阻断。
允许结果 allow/deny/needs_approval/defer，每次记录可解释 reason codes。禁止未经裁决从 Adapter 或 UI 绕行。
## 决策分级
低风险授权内读操作、本地草稿与受控测试可自主执行；有条件授权的工作空间写入、分支及 PR 等按章程；外部发布、付款、删除数据、权限升级、秘密外传默认人工批准或禁止。Owner 可预先授予限定重复动作权限，不提供无限授权。
## 撤权与紧急停止
撤权立即拒绝新动作；未开始的队列失效；运行中任务发出取消并进行状态核对；已经发生的外部副作用不能承诺自动撤销。紧急停止支持全局与项目范围；恢复需明确 Owner 命令。日志不可由 Worker 改写，隐私数据最小化。

## v2：决策委派、策略与执行监控
Decision class L0 操作、L1 实现、L2 经营、L3 组合资源、L4 战略、L5 不可逆高风险。Owner 可在章程内委派 L0-L3，L4-L5 默认 Owner；任何等级都受风险覆盖规则及最小权限限制。策略变更、验收标准变化、扩大授权不得由 Employee 自批。Goal/Strategy Governance 检查目标版本、冲突与变更影响；Quality Governance 检查冻结标准及独立证据；Learning Governance 只允许经验候选进入验证，不得改变权威规则。
Reference Monitor：启动 gate 不是完整安全边界。所有外部写操作必须经过受控 action broker（解析规范资源 ID、动作、参数 digest、当前 mandate、租约、预算与批准，单次消费后记录 intent）；执行环境通过 OS/容器权限、挂载、网络出口和凭据隔离阻止绕过 broker。不能证明隔离的 adapter 禁止执行相应高风险动作；默认无生产凭据、无任意网络、受控工作区。对路径符号链接、子进程、MCP、代理网络、继承环境与 prompt injection 做拒绝测试。broker 在外部结果不明时记 unknown 并核对，不能盲目重复。撤权与在途调用之间存在不可撤销窗口，记录并显式报告。
风险分类包含数据泄露、不可逆性、资金、生产影响、法律/隐私和权限升级；无法分类默认拒绝或人工决策。审批绑定作用域、精确命令摘要、策略/章程版本、截止时间和消费记录，不能由聊天文本或 Worker 结果冒充。

## v3：对外经营治理
新增动作域 channel.read_metrics、content.draft、content.publish、content.update、content.withdraw、community.reply、campaign.spend、experiment.change_product。读后台数据与写账号分离授权；批准精确绑定账号、渠道、内容 hash、时间窗口、金额与动作范围。内容修改使旧发布批准失效。对外回复、发布、付费推广默认需 Owner 明确授权或预设有限 Mandate；禁止刷量、虚假评价、冒充他人、垃圾推广、规避平台限制或未经允许收集个人数据。平台能力和条款未核验则不自动执行；无安全的官方接口时只提供人工发布包或经明确授权且合规的受控方式。
实验预先冻结主要指标、风险护栏、最大支出、停止规则；触发护栏优先停止新增动作，核对在途支出和外部结果。运营角色不能自行放宽审批、隐私或预算，不能自行宣布增长因果成立。

## v4：基础设施权限与信任边界
动作域 infra.observe、node.enroll/drain/revoke、workspace.prepare、service.restart/deploy、backup.create/restore、cloud.resize/purchase/destroy。节点注册、凭据授予、生产部署、公开网络变更、付费与销毁使用精确资源 ID 和风险裁决；默认最小权限、拒绝未知。Node Agent 非 root 运行；安装或特权操作仅通过独立受控授权，禁止任意 SSH/root shell 作为万能执行接口。
节点证书/身份与项目授权分离；受控工具按当前 policy、mandate、dispatch epoch、placement、资源和批准校验每次敏感动作。秘密通过范围限定的短期引用注入，不进事件、报告或 artifact；节点撤销后拒绝新工作、撤销凭据、核对在途。远端 root 可绕过本机隔离，节点可信度和隔离能力须显式声明；不可信节点不得处理敏感数据。网络分区不能视为授权续期。不可逆动作不能仅依赖租约防重，须外部幂等或 reconciliation。

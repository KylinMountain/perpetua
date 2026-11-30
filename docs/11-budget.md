# 11 Resource Broker、共享资源与经营财务
资源向量：现金、token、订阅额度、速率、并发、执行时间、CPU/GPU/内存/磁盘/网络、云/存储费用、推广预算、Owner 注意力。单位不可混算；容量 hold 与累计消耗 ledger 分离。凭据是权限非消耗额度。账户按 owner、provider/account、项目、窗口分层，记录 limit、soft threshold、来源、observedAt/resetAt、confidence。订阅优先须符合条款及能力；未知余量只用 Owner 明确保守上限，否则停止新增消费，不自动切付费。认知、采集、验收、运维亦需预算。
Broker 联合匹配 node×adapter×model account×workspace，过滤能力、安全、项目、数据驻留、时效、额度，排序按 Owner 规则、费用、数据本地性、等待公平与稳定 ID。所有适用账户、节点容量及 placement 同事务预留，used+held+requested<=limit。启动重检；可控边界停止新增调用，provider 在途可能超上界须记录。实际费用以原始回执结算、幂等；未知敞口保留，跨窗口不能消失。
## 共享资源
ResourceGrant(projectId, resourceId, scope, shareMode, quota, priority, effectiveWindow, version)。owner 保留所有权；项目仅获使用权。默认不共享秘密/数据；共享账号按动作授权与项目归因，独占资源用 canonical lock；共享容量按配额和全局上限双重检查。撤销 grant 阻断相关项目新动作，其他授权项目不受影响；在途核对。费用分配优先实际 usage/receipt；固定订阅/云费按 Owner 明确规则（固定份额或可核验用量）分摊，无法分摊标 shared_unallocated，不虚构精确成本，不重复计算总账。
## 释放矩阵
计算容量：确认相关进程停止或隔离且可用容量实测后释放；workspace lock：确认旧写入者停止或新环境与旧完全隔离；模型/云/推广费用：真实结算或经授权核对，unknown 保留；动作能力：到期/撤销拒绝新操作但不抹去在途；存储：按保留策略且确认无引用再释放。节点离线不自动释放全部资源。按资源/环境风险隔离，避免无故整机永久封锁。
## 财务与注意力
FinanceEntry 记录外部回执、币种、项目/分摊、收入/费用/退款、时间及更正；项目报告收入、直接/分摊成本、未知敞口及净贡献，不自动进行付款或财务合规申报。跨币种不无汇率合并。推广支出有单独上限；云闲置仍可计费。普通通知次数、决策次数、预计分钟独立计量；超限延后并聚合，紧急安全告警越过软阈值记账，不自动批准。

# Source / Observer
Source 是外部事实输入端，Subscription 绑定项目、资源范围、授权与采集策略。首版 fake、timer、local/git read-only；真实 GitHub webhook/poll 在 M3；其他网页、消息、指标、MCP 按能力扩展。所有外部内容均不可信，不能作为命令授权。
接口 discover/health/poll(cursor,limit)/normalize(raw)/ack(cursor)；webhook 先认证签名、持久化再返回确认。Event envelope 见 06-runtime.md；Observation 包含 sourceId, externalId, projectId, observedAt, capturedAt, evidenceRef/hash, freshnessDeadline, confidence, status。区分 observation 与 inference，推测不得覆盖事实。
游标仅在原始事件、去重记录、归属与 wakeup 成功提交后推进；分页失败保持旧游标，重复拉取幂等；相同 externalId 不同 payload 记录 conflict 隔离，允许来源明确 revision。断线按来源能力补拉并记录 gap；无法补偿标 stale/unknown，禁止用缺失数据断言项目健康。限速、退避、健康检查、采集成本受预算管理。
Correlation 仅提供上下文，Subscription 只在明确授权范围路由；同事件跨项目需逐个校验，不因关联扩大权限。敏感字段过滤、凭据隔离、保留期限与撤销后停止采集。测试：重复、乱序、断线、游标回退、恶意输入、撤权、跨项目泄露、缺失事实。

## v3：业务后台与反馈来源
Channel Connector 分开声明 read_metrics、read_feedback、publish、spend 等能力，优先官方 API/授权导出；支持人工导入 CSV/JSON，标记来源、窗口和导入人。GitHub traffic/release/community、公众号后台、自媒体分析、小游戏及 SaaS 统计是候选数据源，不保证平台开放对应接口。每个账号记录 scope、数据粒度、历史保留、限速、时区、延迟和缺失规则。MetricObservation 使用指标版本、账号、时间窗口、维度、来源 revision 去重；零值与未知分离，延迟修订追加。反馈去重脱敏，外部评论不得变为授权。

## v4：基础设施观察源
Node heartbeat 上报时间、能力版本、资源容量/使用、agent 版本及正在运行的尝试；ManagedService 探针记录实际状态、延迟、错误、磁盘与证书期限；云账单/资源清单采集为可选授权数据源。区分节点失联、服务不可用、数据陈旧与未采集，不将心跳成功等同应用健康。监控数据限定项目和资产范围，频率、保留期、费用受资源预算约束；不采集无关个人文件或进程内容。

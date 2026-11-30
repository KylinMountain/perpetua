# Owner Experience 与注意力治理
Communication Gateway 接收受认证的 Owner 消息、渠道事件与定时输入，记录 messageId、threadId、actor、project candidates、attachments provenance。模型生成 intent proposal（capture idea / query / change goal / approve / pause 等），查询可直接读取授权数据，变更必须走 Command Bus。模糊对象只提出选项，不猜测；外部消息不能冒充 Owner。
Owner Inbox 包含 Ideas、决策、风险、报告、可恢复阻塞。Decision Card：问题、相关责任、已知事实与证据、选项及代价、推荐理由、精确授权范围、截止与不回复行为、受影响依赖。批准/拒绝由可信界面绑定 command digest；聊天中的模糊同意不自动扩大授权。重复请求合并，事实变化则旧批准失效。
Dashboard 默认展示责任组合、最后有效成果、目标差距、停滞/等待原因、下次行动或唤醒、资源敞口、待决策。支持追溯至证据、审计、task/session；不展示无依据百分比。报告按周期聚合：兑现承诺、成果、未达标及风险、成本/未知、下一步、必要决定。事件投递幂等且记录 delivery status。
Attention 策略：普通信息默认 digest；同一决策只提醒一次或在事实/截止变化时更新；紧急安全事件单独告警。quiet hours、时区、频率、普通通知/决策预算由 Owner 配置；超限延后而非默认同意。等待只阻塞依赖动作。用户可随时暂停、解释、修改报告节奏、查看为何未通知。
衡量每周 Owner 主动催促次数、请求次数、估计决策时间、重复通知率、未处理高风险事项；不以降低通知量为由隐藏风险。M1 先提供 CLI/简易 Inbox 和报告，M5 完整工作台与渠道。

## v3：经营工作台与业务报告
项目卡同时展示产品/研发交付与业务表现：核心指标、窗口、基线、目标差距、数据更新时间/缺口、活动与实验、用户反馈、下一步及阻塞。报告区分已发布产物、实际观测变化、假设、已验证结论、成本和风险；不把 Stars 或阅读量直接等同真实采用。低流量告警按章程阈值聚合，优先输出具体诊断与下一步建议，不因每次波动打扰 Owner。Decision Center 增加发布、推广预算、账号授权、运营策略及实验批准卡。

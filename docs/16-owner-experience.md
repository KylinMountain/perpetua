# 16 Owner Experience
Communication Gateway 记录 authenticated actor/messageId/threadId/project candidates/附件来源；模型解析 typed intent proposal；查询授权数据，变更经 Command Bus；歧义入 Inbox，不猜测权限。Owner Inbox 汇总 Idea、决策、风险、报告、可恢复阻塞。Decision Card: 事实证据、受影响责任、选项/成本、推荐、精确动作 digest、授权范围、截止、安全默认行为；批准可信界面绑定版本。重复合并，事实变化旧批准失效。
Dashboard 显示责任组合、有效成果、目标差距、停滞/合理等待、nextWake、预算/未知、待决策，可下钻审计、任务、session。运营视图：指标口径/窗口/基线/质量、内容与发布、实验、用户反馈；资产视图：节点/能力/授权/容量/服务/费用、排队与核对、排空撤销。无依据不展示进度百分比。

本机对话入口把项目候选和结构化意图存为消息证据。项目或意图不明确时进入 Owner 收件箱等待澄清。确认绑定同一消息的动作摘要、项目版本和十五分钟期限，经原 Command Bus 裁决。新增消息只保存正文和附件的摘要。当前由调用方提交结构化意图，模型解析和外部沟通渠道按后续阶段验收。
报告：Output、Outcome、成本/收入及未分摊、事实与假设、已兑现/未兑现承诺、风险、下步及决定。更正版本引用旧报告，不覆盖；投递幂等，发送失败不改变业务事实。普通信息 digest、quiet hours/时区、重复提醒仅事实/期限变化时更新；安全急讯例外记账。Owner 可询问为什么行动/等待、调整授权/预算/频率。注意力不足不批准。M1 CLI/简易 inbox/report，M5 完整工作台，不依赖桌面保持在线。

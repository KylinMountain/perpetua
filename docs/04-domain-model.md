# 领域模型

Idea -> Project -> Goal -> Milestone -> Task -> Dispatch -> Evidence -> Outcome。

Goal 包含指标、基线、目标值、期限与验收规则。Task 包含目标关联、依赖、验收标准。Dispatch 是一次执行尝试，独立记录 adapter、session、lease、成本与结果。Mandate 绑定授权范围、策略版本、有效期。Decision 保存提议、裁决与理由。Evidence 保存来源、摘要、哈希及验证结果。

Task: proposed -> authorized -> queued -> running -> verifying -> completed；分支 blocked/failed/cancelled。重试产生新 Dispatch；完成须经验收。Dispatch: queued -> claimed -> running -> succeeded/failed/cancelled/unknown。unknown 不自动视为失败并重放副作用。

所有状态变更使用版本检查与审计事件；目标完成独立于任务完成。

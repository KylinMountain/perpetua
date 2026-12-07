# ADR 004 工单状态时间线

2026-12-08 · 研发部 · PP-00013

## 问题

工单只有当前状态。状态变化散落在 `engineering_delivery`、`engineering_delivery_attempts`、`engineering_attempt_history`、`department_reports` 和 `ticket_pull_requests` 里，工单详情页的时间线只列了老板的话、每轮开始/交回和 PR 结果，没有「从哪个状态到哪个状态、谁触发、为什么」。2026-12-07 的 PP-00010 从 Todo 到 In Progress 再到 Blocked（汇报摘要超过 1000 字被判无效），工单页上看不出经过。

## 决定

1. 新增追加表 `ticket_status_events`，一次状态转换一行：工单号、时间、from/to、触发者（老板/秘书/员工/系统）、原因、关联汇报、轮次、PR。动作（追加 note、先别收尾）也用同一张表，`kind` 区分。
2. 状态以七态为准；研发内部状态（queued/running/awaiting_*）先经 `engineeringIssueStatus` 映射，只有七态变化才落状态行，避免同一状态内的噪音。
3. 写入点跟着现有的状态更新走，不另设状态机：开单、offer、开始执行、park/start、revise/追加、交回、Blocked、取消、老板收尾、PR 合并自动收尾。
4. 历史回填只在工单还没有任何事件时执行一次，按 `engineering_delivery_attempts`、`engineering_attempt_history`、`department_reports`、`ticket_pull_requests` 重建；能定位时间的标 `backfilled=1`，定位不了的写一条 `history_missing=1` 的「历史缺失」，不编造时间和 from。
5. 工单详情页仍用原来那一组 `events`：状态事件并入同一列；开始/交回事件本身就代表当时的转换，状态事件附加在它们身上而不是再起一行；`lastReport` 与现有汇报体系保持不变。

## 回填规则

- 有尝试记录：开单记为 Todo；每次 attempts.started_at 记 Todo→In Progress；交回汇报（review/blocked/result）记到对应状态。
- 历史尝试被重排：`engineering_attempt_history.evidence.from` 给出重排前状态，记 X→Todo；`revisionNote` 作原因。
- 当前 Done：PR 合并且 `closed_by=pull_request` 记系统自动收尾，否则记老板收尾；Cancelled 记老板取消。
- 当前 Backlog 但找不到 park 时间：记「历史缺失：不知道何时进了 Backlog」，不猜时间。
- 每条回填带确定性 dedupe key；只有零事件的工单才回填，重复启动不会重复写。

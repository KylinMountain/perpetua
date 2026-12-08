# PP-00017 公众号选题定时器与手动补跑

## 结论

定时器没有在 01:35 提前触发。01:35 那一轮是 **运营部的持久化选题请求**（`runRequestedRounds`）跑出来的：
01:32 老板给正在写的稿子补了一条链接，秘书的 `collect` 把它收进当天收录并排队一次选题；daemon 重启后
`runRequestedRounds` 接上这个请求，01:35:52 落库。它的批次是手动的 `wechat-topics-2026-12-08`，不是定时轮的
`wechat-topics-2026-12-08-auto`。

定时器真正的缺陷在**当天晚些时候**：07:30 之后第一次跑定时轮时（当前 daemon 于 07:44 启动），01:35 的手动轮已经把过去 24 小时
的收录读完，定时轮拿到空窗口返回 `empty`，但 `runDueRounds` 仍把 `last_run_day` 写成当天。于是当天在调度上被
记成“已跑过”；如果之后又有新收录，07:30 这一轮也不会再补。

## 证据

只读查询 `~/.perpetua/employee.sqlite`：

```
-- 当前调度：第 450 分钟（07:30），当天已被标记
operations_schedules: wechat|wechat_topics|450|2026-12-08

-- 00:06 的升级前备份：当天还没跑
before-v84 备份:      wechat|wechat_topics|450|2026-12-07

-- 01:35 的轮次是手动批次，不是 -auto
topic_rounds:         day=2026-12-08  fact_key=wechat-topics-2026-12-08  created=2026-12-08 01:35:52

-- 01:33:11 collect 收下 1 条链接并请求选题，01:33:14 开始执行
secretary_tool_receipts: "记下了 1 条链接。运营部已经接下选题……"  completed=2026-12-08 01:33:11
topic_round_requests:    created=2026-12-08 01:33:11  state=done  detail=recorded
operations_channel_actions: topics|2026-12-08|started=2026-12-08 01:33:14
```

## 调用链

1. `src/core/entry.ts:342-360` 把 `operations.runDueRounds` 和 `operations.runRequestedRounds` 都注册成
   daemon observer；`runtime.run`（`src/core/runtime.ts:298-325`）给每个 observer 一个循环，服务启动后立即开始。
2. 01:32 的秘书 `collect` 走 `src/core/secretary-agent.ts:1348-1355`，调用
   `operations.requestTopicRound`（`src/core/operations.ts:1014-1025`）写入 `topic_round_requests`。
3. 重启后 `runRequestedRounds`（`src/core/operations.ts:1029-1055`）取到 pending 请求，调用
   `topicRound` → `runTopicRound`（`src/core/operations.ts:1377-1491`），用当天作为 `when`，产出上面那个手动批次。
4. 07:44 启动的 daemon 在 `runDueRounds`（`src/core/operations.ts:1506-1527`）里判断
   `minute<=now`（450<=464）且 `last_run_day<>今天`，于是补跑当天定时轮；`runTopicRound` 发现窗口里没有未消费
   收录，返回 `empty`；旧代码对 `empty` 也执行 `UPDATE ... last_run_day=今天`。
5. 之后 07:30 这一轮就被 `last_run_day<>今天` 跳过。

## 时区

`today = localDay(now, timeZone)`、`minute = localMinute(now, timeZone)`，两者都用
`Operations.timeZone()`（Owner 的 secretary 时区，默认取系统时区；本机为 `Asia/Shanghai`）。没有本地时间与
UTC 混用；01:35 不是时区算错造成的。

## 修复

1. **只有真正产出选题才占用当天**：`last_run_day` 只在定时轮 `recorded`（或重启后发现已提交的
   `duplicate`）后写；`empty`、`busy`、`unavailable`、agent 没有可用结果的 `unparsed` 都让当天保持欠着。
   空窗口之后有新收录时，当天的定时轮还能补上：到点后窗口为空，第一条新收录会在下一次检查（约 5 秒内）
   触发当天的定时轮，这一轮可能只读到这一条。除 `recorded`、`duplicate`、`empty`、`busy`、`unavailable`
   之外的结果（`unparsed`，或 agent 已跑完但汇报被拒的 `denied`）都隔 10 分钟再试，避免每 5 秒调一次 agent。
2. **重启语义保持不变并写清楚**：定时分钟是“最早可跑时间”，重启在它之前不跑，在它之后补跑当天；同一轮继续用
   `wechat-topics-YYYY-MM-DD-auto` 去重，提交后调度标记没写也会在重启后补标记而不再出一轮。
3. **手动补跑入口**：新增 `catch-up-topics PROJECT_ID`（CLI）和
   `POST /v1/operations/wechat-topics/catch-up`。管理员在当天被误跳过时可以显式补跑当天定时轮；当天定时轮已存在
   时返回 `duplicate`，不会重复出选题。
4. 文档：`docs/p6-desktop-v2.md` 补充定时语义和补跑命令。

## 测试

- 01:35（本地）重启不跑当天定时轮，`last_run_day` 不变；07:30 才跑且只跑一次。
- 07:30 后启动服务，补跑当天定时轮。
- 空窗口不写 `last_run_day`；之后新收录仍能补出当天的定时轮。
- agent 没有可用结果时当天保持欠着，10 分钟后重试，不写 `last_run_day`。
- 部门不可用时不写 `last_run_day`。
- 轮次已提交、调度标记未写时，重启后返回 `duplicate`，不重复出结果（原有重启用例）。
- 手动补跑当天定时轮一次；已有当天定时轮时返回 `duplicate`。

# 02 外部源码参考与复用论证

以产品愿景为第一约束，外部成熟源码为机制选择依据；不以 Perpetua 当前实现为设计输入。E0 候选；E1 静态文件/函数；E2 可复现实验；E3 本项目契约测试。复用前须固定 SHA、LICENSE/NOTICE、依赖、隔离风险、E2/E3；无证据不宣称能力。架构决策记录问题、候选、源码路径/调用链、限制、选择和测试。

| 项目 | 固定提交 | 本轮核对范围 | 主文档 |
|---|---|---|---|
| DSH Super Agent | [8c32a9dc](https://github.com/deepseek-ai/dsh-superagent-prototype/commit/8c32a9dc5d72c033816c6a8110b37f40cf94fba4) | Intake、评估准入、事务、Effects、assignment 与 session | [架构](03-architecture.md)、[治理](05-governance.md)、[适配器](07-agent-adapters.md) |
| Paperclip | [629281b1](https://github.com/paperclipai/paperclip/commit/629281b1e8a4bae014d682a99aa6cd790508414d) | Heartbeat、预算预留、运行准入、Adapter 契约 | [运行时](06-runtime.md)、[经营](10-stewardship.md)、[预算](11-budget.md) |
| Multica | [cdd784ab](https://github.com/multica-ai/multica/commit/cdd784abad7ceb1bd26be07998358fb58266fb4a) | Daemon 领取与 Claude turn 回执 | [适配器](07-agent-adapters.md) |
| Orca | [88fe7610](https://github.com/stablyai/orca/commit/88fe7610f3add0ed253cbc30a3c80f03c50fb19e) | Dispatch 身份、工作区分配、投递未知状态 | [领域模型](04-domain-model.md)、[运行时](06-runtime.md)、[适配器](07-agent-adapters.md) |
| Octop | [3935f843](https://github.com/TencentCloud/Octop/commit/3935f8438b3d9c0e7eb5c690516e52e3d97cd1fe) | 服务生命周期、Cron、主动投递、ACP 工具与知识检索 | [运行时](06-runtime.md)、[适配器](07-agent-adapters.md)、[预算](11-budget.md)、[记忆与验收](12-memory-evaluation.md) |

## DSH Super Agent

- **触发与裁决。** `Engine.receive` 在 `Store.atomic` 中调用 Intake。评估保存 trigger 集合、evaluation ID 与策略版本，迟到评估会被拒绝。接受时用 assessment 的 scope 形成 mandate 并创建 ticket。Perpetua 借鉴事务入口和版本检查，经营计划的提案范围由独立 Owner mandate 裁决。[Engine](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/core/engine.ts#L46-L104)、[Intake](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/core/intake.ts)、[Evals](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/core/evals.ts#L282-L318)
- **持久副作用与恢复。** `Store.atomic` 用 savepoint，`afterCommit` 回调仅在最外层提交后执行。Effects 持久保存工作并以 seq/generation 匹配更新。执行器通过 assignment 领取 launch、以 ticket 作 session 身份、以稳定请求 ID 交付新的 assignment。重启恢复区分运行中与待启动 assignment，交付前再次检查当前归属。Perpetua 借鉴队列代数与 DSH 原生交付，独立维护执行 lease 和外部对账。DSH 的会话重启恢复不能证明第三方副作用只发生一次。[Store](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/app/store.ts#L131-L163)、[Effects](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/app/effects.ts#L125-L146)、[执行与恢复](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/executor/dsh.ts#L424-L541)
- **产物边界。** Worker 的 ready 报告和所跟进线程的关闭可推进 DSH ticket 终态。Perpetua 采用候选产物回执，独立读取并验证实际产物后决定 Task 验收。原生接入依赖 DSH SDK、Cordis 和会话服务，使用 [M3 契约试点](08-roadmap.md) 检查启动、恢复、取消和回执归属。[Worker 报告](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/core/assignments.ts#L99-L140)、[依赖](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/package.json)

## Paperclip

- **唤醒与执行。** `heartbeat.ts` 的入口把 `enqueueWakeup` 委托给独立 heartbeat 队列。所核对的交互延续执行路径先调用 `reserveRunBudget`，再进入最终所有权门禁，最后调用 adapter。准入后退出且没有交接时，写入账务待处理和未启动标记，再尝试结算。Perpetua 借鉴独立唤醒、运行前复核和未启动对账，使用 SQLite 持久队列和启动检查点。[Heartbeat 队列](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/server/src/services/heartbeat/queue.ts#L2785)、[执行门禁与账务恢复](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/server/src/services/heartbeat.ts#L3204-L3238)
- **资源与协议。** `reserveRunBudget` 在账务事务中锁定组合控制、运行与恢复归属，检查现有预留，再写 run 级账务。适配类型独立表示 session、执行上下文、用量检查点和终态。PostgreSQL 锁和公司账务依赖与首版 SQLite 单写模型不同。Perpetua 独立实现分层、多维和跨周期账本，按 [M2](08-roadmap.md) 验证预算竞争、重复结算及未知敞口。[预算预留](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/server/src/services/budget-reservations.ts#L103-L181)、[预算锁](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/server/src/services/budget-admission-controls.ts)、[适配器类型](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/packages/adapter-utils/src/types.ts)

## Multica

- **容量与远程领取。** Daemon 的 `runBatchPoller` 先取得本地执行槽位，再按 `runtimeIDs` 和容量调用 `claimTasksWSFirst`，服务端以 `ClaimTasksForRuntimes` 处理批量领取。Perpetua 在单个 daemon 内复用容量先于领取的原则。远程注册、心跳和领取协议需要额外的身份和断线恢复，首版采用本地 SQLite 领取。[容量与领取](https://github.com/multica-ai/multica/blob/cdd784abad7ceb1bd26be07998358fb58266fb4a/server/internal/daemon/daemon.go#L5624-L5698)、[WS 领取](https://github.com/multica-ai/multica/blob/cdd784abad7ceb1bd26be07998358fb58266fb4a/server/internal/daemon/wsrpc.go#L339)、[服务端领取](https://github.com/multica-ai/multica/blob/cdd784abad7ceb1bd26be07998358fb58266fb4a/server/internal/service/task.go#L4378)
- **回执归属。** Claude adapter 用命令 UUID 识别当前 turn。从已知版本能力或生命周期帧判断应存在 started，尚未观察到当前命令开始时过滤旧 result。缺少版本或相应帧的旧 CLI 保留兼容路径。Perpetua 独立实现请求归属校验，无法归属的终态由对账处理。M4 覆盖恢复后的旧 result、真实空 result 和缺失帧。[许可证审查](09-license-review.md)记录源码使用限制。[Claude 事件归属](https://github.com/multica-ai/multica/blob/cdd784abad7ceb1bd26be07998358fb58266fb4a/server/pkg/agent/claude.go#L519-L545)、[回归样例](https://github.com/multica-ai/multica/blob/cdd784abad7ceb1bd26be07998358fb58266fb4a/server/pkg/agent/claude_resume_test.go)

## Orca

- **Dispatch 与工作区。** `startWorker` 调用本地 worker 启动路径。本地路径解析已有工作区或新 worktree，创建启动 Dispatch，安置 Worker，再处理就绪和投递。直接派发给现有终端时，`orchestration.dispatch` 检查 Task ready，并把 pane 与进程实例绑定到 Dispatch；已明确失败时记失败，投递未知时保持开放。Perpetua 借鉴工作区分配和活跃尝试身份，对外部未知执行独立对账。Worktree 提供工作副本隔离，权限另由运行环境约束。[启动入口](https://github.com/stablyai/orca/blob/88fe7610f3add0ed253cbc30a3c80f03c50fb19e/src/main/runtime/rpc/methods/orchestration/worker/worker-start-method.ts#L66)、[本地工作区与启动](https://github.com/stablyai/orca/blob/88fe7610f3add0ed253cbc30a3c80f03c50fb19e/src/main/runtime/rpc/methods/orchestration/worker/start/local-worker-start.ts#L79-L265)、[现有终端派发](https://github.com/stablyai/orca/blob/88fe7610f3add0ed253cbc30a3c80f03c50fb19e/src/main/runtime/rpc/methods/orchestration/runs/dispatch-methods.ts#L77-L207)
- **持久执行状态。** Orchestration DB 初始化 SQLite 表和迁移，启动时检查已完成 Dispatch 对应 Worker 的结算。结算在获取写锁后重查。Perpetua 参考该持久状态与执行身份机制，独立实现 Owner 授权、lease 和验收。M2 验证未知状态和迟到事件，M3 验证 worktree 及权限边界。[SQLite 生命周期](https://github.com/stablyai/orca/blob/88fe7610f3add0ed253cbc30a3c80f03c50fb19e/src/main/runtime/orchestration/db/orchestration-db.ts)、[结算与启动核对](https://github.com/stablyai/orca/blob/88fe7610f3add0ed253cbc30a3c80f03c50fb19e/src/main/runtime/orchestration/db/worker-dispatch/worker-dispatch-settlement.ts)

## Octop

- **后台调度与渠道。** Server 装配 Gateway、CronManager 和主动投递调度。Cron 从启用的持久配置恢复本地调度，每次运行领取 lease 并续租，失去 lease 时取消其异步执行。主动投递结合用户活动、时区、可用时段、Agent 忙碌及待人工确认。Perpetua 借鉴后台服务恢复和投递节奏，经营唤醒和 Owner 汇报各有持久状态，采用自己的预算及消息重试规则。[服务装配](https://github.com/TencentCloud/Octop/blob/3935f8438b3d9c0e7eb5c690516e52e3d97cd1fe/src/octop/infra/server.py#L563-L640)、[Cron 恢复与领取](https://github.com/TencentCloud/Octop/blob/3935f8438b3d9c0e7eb5c690516e52e3d97cd1fe/src/octop/infra/cron/manager.py)、[投递时机](https://github.com/TencentCloud/Octop/blob/3935f8438b3d9c0e7eb5c690516e52e3d97cd1fe/src/octop/infra/proactive/scheduler.py#L612-L631)
- **ACP 与知识。** ACP 的 managed turn 装配工具规格，底层 session/new 与 session/load 交由锁定的 `octop-harness` 1.0.13。知识检索按可见知识库、已就绪文档和上下文限额选取。Perpetua 将 ACP 保留为接口候选，M4 验证真实后端能力后再确定接入。项目记忆首版用结构化 SQLite 和关键词检索，验收与贡献模型由 Perpetua 定义。[ACP 装配](https://github.com/TencentCloud/Octop/blob/3935f8438b3d9c0e7eb5c690516e52e3d97cd1fe/src/octop/infra/agents/acp/turn.py)、[知识范围与排序](https://github.com/TencentCloud/Octop/blob/3935f8438b3d9c0e7eb5c690516e52e3d97cd1fe/src/octop/infra/knowledge/retrieve.py#L71-L139)、[依赖锁](https://github.com/TencentCloud/Octop/blob/3935f8438b3d9c0e7eb5c690516e52e3d97cd1fe/uv.lock)

## 复用结论及剩余验证

首版自研统一经营、治理、账本、任务与执行契约。五个参考仓库仅作机制对照。DSH 只经原生接入边界试点，SDK 与运行权限通过 M3 后再定。Paperclip、Multica、Orca、Octop 的决定是独立实现本项目所需机制。具体代码复用候选经 E2/E3 及依赖审查后重新评估。

| 项目 | E2 样本与实际结果 | 复用边界 |
|---|---|---|
| DSH | 直接运行固定版 Effects，以临时 SQLite 和受控 handler 验证旧回执保留新代数 | 沿用机制。Perpetua 的实际启动围栏与 SQLite 事务独立实现 |
| Paperclip | 直接运行固定版队列排序函数，核对 readiness、等待时长及人类任务优先。替换的导入仅为原文件中的唤醒常量 | 自研单机排序和账本。该实验未运行 PostgreSQL 预算事务 |
| Multica | 固定版上游 Go 包通过两项 Claude 回执与生命周期回归用例 | 独立实现基于请求身份和能力声明的回执归属。未运行完整 daemon |
| Orca | 直接运行固定版 Worker 结算入口，以临时 SQLite 和受控状态转换接口验证启动核对只处理已结算 Dispatch | 独立实现核对。未运行上游生命周期图、PTY 和宿主运行时 |
| Octop | 从固定版源码装载调度的纯函数，核对活动时段、忙碌延迟和允许投递 | 独立实现注意力和报告节奏。未运行渠道、生产投递及 ACP |

给 `PERPETUA_REFERENCE_ROOT` 指定固定源码快照根目录，保留 DSH、Paperclip、Octop 目录和 Orca.tgz，给 `PERPETUA_REFERENCE_PYTHON` 指定 Python 3.12+。运行 `node --experimental-transform-types --test test/probes/reference-mechanisms.mjs`，4 项通过。Multica 的 `server` 目录运行 `go test ./pkg/agent -run 'TestClaude(ReportsCommandLifecycle|ResumeIgnoresResultOfReRunInterruptedTurn)$' -count=1`，Go 1.27.2 下通过。实验未引入参考仓库源码作为产品依赖。

上游应用的完整运行、真实平台接入和 OS 隔离需要单独证据。Anthropic Always-On 文章仍是非源码候选。历史研究保留于 research/。依赖及通知义务见[许可证审查](09-license-review.md)，验证范围见[验收矩阵](17-acceptance.md)。

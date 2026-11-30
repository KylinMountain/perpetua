# 04 项目经营与多项目自主规划
## 两层闭环
经营循环：观察 → 识别目标差距 → 选择有价值的行动 → 提议计划 → 治理裁决 → 执行 → 验收 → 更新项目状态 → 重新观察或等待。
执行循环：领取已授权任务 → 运行 → 收集证据 → 验收 → 结算 → 归还控制权。
经营循环的责任在 Steward，而非 Worker；每个项目有稳定 stewardId，重启与更换模型不改变责任归属。
## 唤醒
触发来自 Owner 指令、定时复盘、项目事件、任务验收、审批结果、预算恢复、依赖完成。每次记录触发原因与上下文版本。合并同一项目待处理唤醒；处理期间的新事件排入下一轮，不覆盖。
## Planning contract
输入：章程、当前目标、目标差距、最新证据、在途任务、依赖、历史失败、权限摘要、预算及待审批事项。
输出：候选动作列表，每项包含目标关联、预期成果、价值依据、验收条件、成本上界、风险、依赖、停止条件；或 waitUntil/eventCondition 与理由。模型不得决定预算或授予权限。
候选计划先检查结构、目标版本、重复任务、依赖环、权限及资源。允许拒绝低价值工作。任何计划被替代时，旧未启动任务冻结；运行中任务需明确取消/继续决定。
## Portfolio
每个调度周期先过滤不可执行、无授权、预算不足、依赖未满足的候选，再按 Owner 优先级、期限风险、可解释价值评估、资源占用、公平性选择。首版采用确定性优先级队列加等待时间 aging，设每项目并发上限；价值分仅作同档排序的辅助输入，必须记录理由。低优先级项目可获约定最低份额，但不能超预算。
## 防空转
跟踪最后有效 Outcome、连续无进展轮数、重复失败指纹、近期成本。默认连续三次相同失败停止同类自动重试并重新规划；连续三个经营周期无有效进展触发健康评估，具体阈值可配置。无可行行动时进入等待并安排明确复查条件，而非持续调用模型。达到停止条件后生成一次聚合报告，不重复骚扰。

## v2：Employee Cognitive Loop 与责任经营
每个 active Responsibility 必须满足：存在在途有效动作、未满足的依赖、明确 nextReviewAt/wakeCondition 或可解释的停止裁决之一。Scheduler 定期扫描缺失这些条件的责任并补发经营事件。
Perceive：读取具时效的 Observation，生成不可变 snapshot；Recall：检索未兑现 Commitment、历史决定、相关 Episode；Reason：形成 gap、假设、冲突与价值判断，引用证据；Plan：输出候选动作或 wait；Govern：确定性内核校验并预留；Act：派发或执行受控操作；Reflect：比较目标指标、验收与实际成本，写 Episode 和经验候选；Continue/Sleep：提交 nextWake 或明确停止原因。每步持久 checkpoint；不以模型自由文本作为权威状态。
周期类型：事件响应、常规经营、战略复盘、任务结果反思、记忆整理。战略复盘提出建议，不自动改 Owner 战略。每轮设置最大模型调用、时限、候选数与连续无成果阈值；超过上限保存 checkpoint 并退避。禁止无差别扫描所有项目、无限自唤醒。默认连续三次重复失败重新规划，仍失败则有条件等待或升级。
Planning proposal 结构：snapshotVersion, responsibilityId, goalId, commitmentIds, gapEvidenceIds, alternatives, expectedOutcome, criteria, resourceUpperBounds, risk, dependencies, stopCondition, nextReviewAt。候选哈希去重，计划只可引用有效目标与事实；过时 snapshot 重新评估。拒绝无明确价值依据的候选。
Portfolio 调度先检查责任、承诺截止、依赖、资源和风险，再按 Owner priority band、到期紧迫度、等待 aging、预计价值/成本（仅同档辅助）和稳定 ID 排序。设每项目并发与保留份额，避免新想法自动抢占承诺；资源不足时提出取舍，不擅自改变战略。Goal Engine 按目标类型与窗口计算 gap，持续目标保持 active；冲突交 Governance。

## v3：跨职能经营与增长闭环
每次经营轮次根据 Charter 和目标差距选择所需职能：Product 识别用户价值与采用障碍，Research 提供外部证据，Engineering 交付，QA 独立验收，Operations 推广与社区，Analytics 观察/评估。Chief of Staff 负责跨部门依赖、优先级、资源、最终经营报告，责任仍归 accountable Employee。WorkRequest 转换为已有计划和任务，避免部门之间无限转派；交接须有产物、证据、验收、截止和接收方，超时回到经营轮次。
Growth Loop：感知指标→发现差距→分析事实和可能原因→提出假设→批准实验→实施→观察→复盘→更新产品/运营计划或等待。发布/上线后必须创建测量承诺及持久唤醒，不能发布后结束责任。数据缺失时优先补测量能力；数据成熟前不反复调用模型。业务低表现可形成研发/产品候选需求，但仍经组合优先级和治理裁决。

# Perpetua 设计与实现评审：从部门工作流到持续责任闭环

- 评审日期：2026-12-03（Asia/Shanghai）。
- 核对版本：`6dfdc0c4f504ef33ef6da2d365c323d4d948738f`，即本次评审时的 `main`。
- 文档性质：固定版本的实现评审与收敛建议。
- 核对方式：阅读设计、关键调用路径和相关测试；本次未运行 Owner 的 Mac、真实 Agent、公众号账号、SSH 发布机或测试套件。
- 证据边界：源码接线、测试代码覆盖、仓库已有验收记录、真实业务运行分别陈述；不以 PR 合并或模拟测试推导完整生产能力。

本文将当前讨论整理为可追溯的工程记录。**设计目标、代码事实与建议分开表达；建议尚未等同于已采纳的规范或已交付的功能。** 领域状态、事务和验收仍以 [04 领域模型][domain]、[13 接口与事务][interfaces]、[17 验收矩阵][acceptance] 为准。后续接受的设计变更应回写对应规范，避免新增竞争状态机。

## 1. 核心判断

Perpetua 的产品目标已经收敛为个人 AI 公司式的分工：Owner 提供方向和边界，秘书承担沟通，部门承担持续责任，Codex、Claude Code、DSH 执行具体工作。已有独立 daemon、持久状态、授权、恢复和真实 Agent 入口，不能再仅按任务列表理解。

当前瓶颈在于：**把长期责任、下一步判断、真实执行、独立验收和继续推进连成同一条可信链路。** 公众号工作流已有具体产出和初步反馈；研发部主要形成了“观察活动 → Owner 确认具体目标 → 执行一次 → 可选测试验收”的流程。后续成熟度应以 Owner 无需再次催促时的行为衡量。[愿景][vision] · [研发巡检][engineering] · [工程交付][delivery] · [运营流程][operations]

本次最重要的五项洞见：

1. 持久保存目标已经成立；理解目标差距并自主产生下一轮工程工作的能力仍较弱。
2. 真实部门工作流复用了部分治理，但预算、执行和验收尚未完全采用通用 dispatch 链路。
3. “Agent 返回”“产物存在”“独立验收通过”“目标取得进展”需要一致而清晰的表达。
4. 临时额度不足、通知失败和外部回执缺失，都可能把持续推进的责任重新交还给 Owner。
5. 下一阶段宜围绕单机上的两项独立责任完成连续验收，再按实际需要扩展部门和远端执行。

前四项的具体事实与影响见第 5 节；第五项是本次评审建议。

## 2. 产品目标与职责边界

### 2.1 长期责任是核心对象

Owner 希望在转移注意力以后，side project、公众号和研究仍有持续进展。设计用三个不同对象承接这个要求：

| 对象 | 职责 |
|---|---|
| Employee / Responsibility | 长期负责目标、承诺、边界、复查和交接 |
| Agent | 提供可替换的执行能力 |
| Session | 保存一段有界工作上下文 |

会话结束、执行器切换或 daemon 重启，都不应使已接受的责任消失。新 Idea 应先进入候选流程，不随意抢占已有承诺。Owner 沉默不构成新的批准；一个待决策事项只应阻塞依赖它的工作。[愿景][vision] · [需求][requirements] · [自主经营][stewardship]

### 2.2 面向 Owner 的组织形态

| 层级 | 设计职责 | 评审关注点 |
|---|---|---|
| Owner | 方向、授权、预算、关键取舍 | 是否仍需逐条分派或反复催促 |
| 秘书 | 理解指令、汇总报告、提出必要决策 | 是否减少上下文切换和打扰 |
| 研发部 | 推进工程项目并交付可核查成果 | 是否能理解现状、续接工作并决定下一步 |
| 运营部 | 内容生产、渠道经营、效果观察与改进 | 是否形成数据驱动的下一轮 |
| 实验室 | 有限研究与验证，提出立项或搁置建议 | 是否受预算约束且不抢占正式承诺 |
| 执行 Agent | 完成具体工作 | 能力、上下文和执行结果是否明确 |
| 机器资源 | 提供运行环境、工具和网络条件 | 是否与责任、权限和状态分离 |

部门是职责分组；写稿、审稿、测试是工作步骤。一个部门不必对应一个常驻模型进程。这些是 [24 秘书与部门][organization] 的目标职责，不能直接当作实现完成情况。

目标职责关系如下；图中完整反馈链路是评审标准，并非当前所有流程均已实现的声明。

```mermaid
flowchart TD
    O["Owner：方向与关键决策"] <--> S["秘书：对话与汇报"]
    S <--> D["部门：持续责任与下一步"]
    D --> G["治理：权限、预算、权威状态"]
    G --> A["Agent：具体执行"]
    A --> V["产物、验收与业务数据"]
    V --> D
    V --> S
```

## 3. 当前技术架构

### 3.1 已经独立的长期控制层

当前主逻辑为 TypeScript / Node.js，SQLite 启用 WAL、外键和事务；独立 daemon 提供控制 API 与工作台。Web 工作台使用原生 JavaScript，Tauri/Rust 承担桌面壳。DSH、Codex、Claude Code 提供不同的执行入口。[项目配置][package] · [存储][storage] · [daemon 装配][entry] · [Web][web] · [Tauri][tauri]

从代码职责看，Perpetua 自己掌握长期状态、治理、调度和汇报，DSH 并非唯一的权威状态宿主。这个选择支持执行器替换，也意味着 Perpetua 需要维护自己的状态一致性和恢复契约。这是对实现职责的判断，与 [03 架构][architecture] 中“不绑定单一模型或框架”的目标一致。

### 3.2 两套入口与部门执行分支

| 路径 | 当前实现 | 应如何理解 |
|---|---|---|
| 旧 `perpetua daemon` | `Store + Runner + planning-worker`，默认 `~/.perpetua/state.sqlite` | 保留的旧运行入口 |
| 新 `perpetua employee start` | `Storage + Governance + Runtime`，默认 `~/.perpetua/employee.sqlite` | 当前 Employee 工作台使用的内核 |
| 新内核内的工程部门 | `engineering_delivery → departmentCall → run → accept` | 通过 observer worker 驱动的专用交付路径 |

CLI 根据命令分流，并非默认同时启动两套 daemon。工程部门也并非完全绕过治理：它检查项目状态、版本、部门和目标范围，消费 Owner 确认，并通过治理事务写汇报。差距在于，它没有完整经过通用执行 worker 的派发、预留和验收链路。[CLI][cli] · [装配][entry] · [运行时][runtime] · [工程交付][delivery]

**评审判断：**需要明确权威入口、旧入口的兼容策略，以及真实部门流程应共享的治理语义。不能从通用内核通过某项验收，直接推导专用部门路径具有同等保障。

## 4. 当前能力与业务流程

### 4.1 能力快照

| 能力 | 已有实现 | 当前边界 |
|---|---|---|
| 项目发现 | 根目录扫描、草稿登记、历史会话关联、pin/reuse 决定 | 发现与选择会话不等于工程执行已续接该会话 |
| 秘书 | 真实会话、专属 `memory.md`、自然语言提案、早报与日报 | 状态变更提案仍经确认；周报尚无对应流程 |
| 研发巡检 | 会话活跃时间、Git 提交、分支、未提交文件、停滞报告 | 当前路径未读取会话尾部、开放 PR 和 CI 来形成完整工程判断 |
| 工程交付 | 调用本机 Agent 在项目目录执行；配置 check 时可运行验收；中断后只核对 | 尚未接入项目旧会话；无 check 的正常调用仍可记为 done |
| 通用规划 | 默认选授权目标；可选本地模型读取观察和记忆后选择目标或等待 | 尚未承担生成工程下一步与连续拆解长期目标的职责 |
| 项目记忆与经验 | 范围、有效期、撤回、证据引用和经验验证机制 | 结构化记忆存在不代表每条执行入口都装配了相同上下文 |
| 公众号 | 阅读信号、每日选题、选择后写稿、草稿上传、文章关联、部分复盘反馈 | 独立审稿、真实发表回执和部分测量仍有衔接缺口 |
| 实验室 | Idea 捕获、归属及 Agent 配置 | `agentRoles.lab.wired` 为 false，想法验证角色尚未接入真实运行 |
| 机器资源 | 本机/SSH alias 登记、可达性检查、指定主机执行公众号上传 | 不能据此宣称通用远端 Agent 调度和断线恢复完成 |
| 通知 | 持久报告、feed、即时与简报分别消费 | 默认是本机桌面通知；失败弹窗未保证自动重试送达 |

证据：[项目入口说明][readme]、[秘书][secretary-agent]、[巡检][engineering]、[交付][delivery]、[规划][planner]、[记忆][memory]、[经验][experience]、[运营][operations]、[Agent 配置][agents]、[主机][hosts]、[SSH 上传][wechat-publish]。

### 4.2 研发部当前实际流程

1. 自动登记的项目先为 draft；确认章程后才进入持续责任。
2. 巡检根据本机会话活动和 Git 状态报告活动或停滞。
3. 有 `engineeringScope` 时，Owner 选择继续才把本次交付从 offered 排入 queued。
4. 没有该 scope 时，“继续”主要延后提醒，并提供去工作台取得续接命令的路径。
5. 执行 Agent 直接在原项目目录工作，分支和提交交给 Agent 处理；当前 prompt 要求不推送、不发布、不开 PR。
6. 配置 check 时，执行前保存测试文件摘要，执行后核对未变并运行 Node 测试。重启发现 running 时转入 interrupted，先核对现有结果，不盲目重新派发。

这是“观察活动 → 确认具体目标 → 一次执行 → 可选验收”。“理解旧项目上下文 → 自主选择下一步 → 根据结果继续”的接线仍需完成。上述结论限定于研发部工程交付路径。[巡检：`patrol/applyAnswers`][engineering] · [交付：`configure/runDeliveryAgent/accept/next`][delivery]

### 4.3 公众号当前实际流程

| 环节 | 当前接线 |
|---|---|
| 阅读输入 | 采集端推 reading signals；`push-knowleaf` 在采集端转换 KnowLeaf 数据，daemon 不直接扫描该数据库 |
| 自动选题 | 按渠道时间表读取最近尚未处理的完整一天，生成 2–4 个选题，并校验选题对输入记录的引用 |
| Owner 选择 | 选题决定到期默认 defer；未选择的这篇内容不会自动写稿 |
| 写稿和排版 | 选定后调用配置的 Claude/Codex/DSH 与写作 skill，要求 `final.md`、`final.wx.html` |
| 草稿上传 | 再次批准后，核对内容摘要与主机，经 SSH 调用公众号 `draft/add`，保存 `mediaId` |
| 公开发表 | 当前流程要求 Owner 到公众号后台预览与群发；随后由 Owner 或外部客户端提供真实文章关联 |
| 观察窗口 | `article-published` / `/v1/operations/article` 关联文章 ID、账号、发表时间及 cohort 后，建立 6/24/72 小时窗口 |
| 复盘 | 在同项目、账号、cohort 和观察窗口中，与历史已知读数的中位数比较；缺失保持未知 |
| 下一轮 | 最近三条非 pending 的窗口复盘摘要进入下一次选题 prompt，低于基线时建议单因素调整 |

这里的“三条”是窗口记录，可能来自同一篇文章，也可能处于 missing；不是“最近三篇已验证文章”。cohort 来自文章关联参数。当前反馈属于基线比较与提示词输入，不能推导因果归因、自动 A/B 实验或流量提升已经成立。[运营：`topicRound/writeChosenDrafts/publishApproved`][operations] · [关联与复盘][followup] · [上传脚本][publish-script]

## 5. 主要发现：事实、影响与建议

### F01. 持续授权与下一步规划尚未贯通

**代码事实：**默认 `fixturePlanner` 选择已有授权目标；可选 `loopbackModelPlanner` 把观察和记忆加入输入，但输出仍为一个给定 goal ID 或等待原因。工程交付由具体 scope 与 Owner 确认启动；发现出的 pin/reuse 会话决定未传入 `runDeliveryAgent`。[运行时][runtime] · [规划器][planner] · [交付][delivery] · [装配][entry]

**产品影响：**Owner 仍承担一部分选取下一步和重建上下文的工作。秘书已经能思考和续接自身会话、运营已经能自动选题，因此不能把本项扩展为“系统没有模型判断或任何自主推进”。

**建议：**把项目级目标、已有授权、承诺、工作上下文、验收结果和下次唤醒组成真实经营轮次。低风险内部工作在现有授权内继续；改变方向、增加资源或对外动作依照各自权限处理。原会话可续接时传递正确会话信息；不可续接时提供可追溯的项目上下文，不要求重新询问已经明确的目标。

### F02. 工程 done 尚不保证独立验收

**代码事实：**`engineeringScope.check` 可选。正常调用返回后，`accept()` 在无 check 时直接记录 done，并在汇报中注明没有配置验收测试。配置 check 时确实检查文件摘要并执行 Node 测试；普通执行错误和验收失败会进入 blocked。停机中断保留待恢复状态，重启后先核对；无 check 的中断恢复也会进入阻塞。当前冻结的是指定测试入口文件，不是完整验证依赖图或隔离环境。[交付：`engineeringScope/accept/runCheck/next`][delivery]

**产品影响：**Owner 仅看“完成”状态时，容易高估验证程度。现有测试覆盖了批准门禁、stub Agent 改文件、真实 Node check、修改测试文件拒绝和重启核对，但不等于真实工程项目已证明可以无人值守持续交付。[工程交付测试][delivery-test]

**建议：**汇报区分产物存在、独立验收和目标贡献，并映射已有 Artifact/Evaluation/Outcome，不另造竞争状态。无充分证据时保留未验收语义；为工程任务选择与目标相关的验收方式，并明确验证输入、依赖与环境的信任边界。目标已有通过的测试不自动证明本轮交付产生了新贡献。

### F03. 执行、预算与恢复语义仍有分叉

**代码事实：**旧 runtime、新 Employee 入口及新内核中的部门专用路径并存。工程交付直接使用 `engineering_delivery` 与 `departmentCall`；通用任务预算使用 reservations，部门调用使用单独的每日计数。未设置部门上限时不限制该部门调用次数，token 用量作为回执保存。Codex/Claude 另有新鲜供应商额度门禁；DSH 没有对应 quota API。[CLI][cli] · [装配][entry] · [部门预算][budget] · [Agent 额度][agents]

**产品影响：**“可执行”“预算不足”“完成”“中断恢复”的保证取决于具体路径。不能据此断言所有预算无限或所有治理失效；也不能把部门次数上限当作统一 token/金额硬上限。

**建议：**先明确哪些语义必须共享，再按纵向流程收敛派发、资源、证据和恢复。给旧入口写明兼容、迁移或退役策略，保留数据与证据。减少分叉不等于要求重写所有模块或立即删除旧数据库。

### F04. 临时额度不足未能自动续接原写稿工作

**代码事实：**部门每日调用次数上限可在写稿前拒绝调用；`writeChosenDrafts()` 会把该 draft 记为 failed。`nextChoice()` 排除已经存在 draft 的选择，次日次数归零不会使这份稿件自动重新入队。`retryDraft()` 当前只接受 `detail='interrupted'` 的失败。本项来自调用路径分析，本次未新增实跑复现。[部门预算][budget] · [运营：`nextChoice/writeChosenDrafts/retryDraft`][operations]

**产品影响：**短期资源不足可能留下需要 Owner 再介入的工作。测试证明计数跨日归零，不代表原稿件跨日恢复已经成立。[运营测试][operations-test]

**建议：**区分可以定时恢复的等待、需要改变条件的阻塞，以及外部结果未知；利用现有调度与状态契约记录恢复条件和时间。资源恢复后继续原工作并保持幂等。外部结果 unknown 时先核对回执，不因时间到达而盲目重放。

### F05. 通知持久化不等于送达可靠

**代码事实：**`notifyNext()` 吞掉通知异常，随后保存消费游标；默认系统通知也忽略命令错误。报告和 feed 仍保留在工作台。免打扰期间跳过弹窗是明确策略，应与投递错误区分。默认通知渠道为 macOS 通知中心或 Linux `notify-send`。[秘书：`systemNotify/notifyNext`][secretary-agent]

**产品影响：**无法保证失败的本机弹窗会重试；这不等于报告丢失，也不证明所有通知都会失败。当前能力不能描述为手机推送或跨设备消息渠道。

**建议：**区分报告生成、待投递、通道接受和用户可见证据。失败应有持久原因与有限重试；免打扰遵循 Owner 策略，不通过补发大量旧弹窗消耗注意力。通知保证应与实际通道能提供的回执一致。

### F06. 内容存在检查与独立审稿尚未衔接

**代码事实：**写稿结束主要检查 `final.md` 存在且非空，有 HTML 才进入草稿上传决策。当前部门流程没有独立 Codex 审稿、事实验收和失败退回重写的明确步骤；质量主要由同一次 Agent/skill 承担。[运营：`writerPrompt/writeChosenDrafts`][operations]

**产品影响：**生产线可以形成文件，但没有充分证据让 Owner 将“定稿已写好”视为“质量已验证”。

**建议：**冻结可核查的内容标准与来源，单独记录审稿结论和证据；不通过时在授权和预算内修订，达到尝试上限后报告阻塞。具体由哪个 Agent 或工具负责审稿，可以继续配置，不以角色名称代替独立性。

### F07. 草稿上传与真实发表需要清晰区分

**代码事实：**`operations_publications.state='published'` 在当前路径表示草稿上传成功；`mediaId` 是草稿回执。公开发表后的真实文章信息，需要通过已有接口另行关联。该接口可以由外部自动化调用，不能绝对表述为只能人工逐字段录入。[运营：`publishApproved/reportKnownUpload`][operations] · [上传脚本][publish-script] · [文章关联：`link`][followup]

**产品影响：**状态名称容易使界面、汇报或后续流程把“草稿已上传”误认为“文章已公开发表”。

**建议：**在报告和接口中明确草稿回执与公开发表证据。完善真实发表事件的关联方式；任何字段或状态调整均须与现有领域契约及迁移一起处理。上传成功不应凭空产生公开发表事实。

### F08. 测量窗口与来源粒度需要一致

**代码事实：**`ArticleFollowup.due()` 仅对窗口末端对齐北京时间零点，并满足账号、授权和日期条件的记录尝试自动读取；只有新鲜读数才用于填充窗口。对齐窗口暂时缺数时，若结果不是 denied 且仍处于 `dueAt + 24h` 以内，会保持 pending，至少隔一小时重试；不能取得可用数据的其他分支记录 missing，并支持通过 `record()` 补录。并非每篇文章都能自动取得精确的发表后 6/24/72 小时数值。[文章复盘：`due/record`][followup]

**产品影响：**测量承诺已经建立，但真实来源不一定能兑现该粒度。missing 不能解释为零阅读；同龄窗口比较不能随意换成另一时间范围。

**建议：**明确采用来源支持的统计窗口，或补充能够提供目标窗口证据的采集能力。记录统计范围、成熟时间、数据质量与补拉期限。先使测量可兑现，再扩大诊断与实验；当前单因素建议应保持假设性质。

### F09. 规范与实现之间已有漂移

**代码事实：**[24][organization] 的“尚未实现”仍列有后续已部分实现的模型秘书、自然语言意图、选题和巡检。其研发流程写独立 worktree 和开 PR，最新交付改为直接在原项目工作，并要求不推送和不开 PR。巡检默认时间也从文档中的 06:00 变为代码中的 07:45。[巡检][engineering] · [工程交付][delivery]

**产品影响：**只阅读规范或旧阶段报告，可能同时低估已有能力并高估未交付能力。

**建议：**逐项决定是更新规范还是补实现，记录选择与理由。工作目录和分支策略是需要明确的工程取舍；本评审不自动要求恢复旧方案。把“目标规范”“固定版本评审”“验收记录”分清，避免用阶段编号或测试数量代替产品验收。

## 6. 建议的收敛顺序

以下是建议的工作顺序，不新增一套 P/M 阶段，也不表示已有实施授权或完成状态。

| 顺序 | 收敛主题 | 可评审交付 | 退出依据 |
|---|---|---|---|
| 1 | 对齐当前规范与事实 | 明确完成语义、工程目录/分支策略、旧入口边界、部门授权边界 | 规范与当前实现差异有明确处理结果 |
| 2 | 真实部门流程共用治理 | 选一条工程交付和一条内容流程，统一必要的资源、证据及恢复契约 | 相同限制在通用与部门路径均有效 |
| 3 | 项目级持续授权与上下文接续 | 授权内选择下一步；传递原会话或结构化上下文；使用验收结果 | 第二轮工作由第一轮事实触发，无需新的“继续” |
| 4 | 临时阻塞和投递恢复 | 额度恢复、失败重试、未知回执核对、通知结果记录 | 故障后继续原工作，无重复外部副作用 |
| 5 | 运营质量与真实数据 | 独立审稿、真实发表关联、可兑现窗口、反馈进入下一轮 | 人工步骤和自动步骤清楚，效果结论有来源 |

实验室自动验证和通用多节点按实际业务需要推进。现有 SSH 上传是有用能力，但不应代替远端身份、租约、fencing、容量与断线核对的验收。长期单机责任闭环可先成立。[多节点规范][distributed] · [当前路线][roadmap]

## 7. 下一阶段的行为验收建议

### 7.1 验收目标

针对明确需要多轮推进的目标，Owner 给出可执行边界和有限预算，随后不再发送“继续”。系统应根据第一轮实际产物、失败或反馈，在目标尚未满足且原授权仍有效时启动第二轮；同时另一项独立责任继续运行。目标已经满足时，应有依据地完成或进入后续观察，不能为了满足轮次数继续制造工作。

可以使用压缩时间和故障注入验证架构行为，不等待固定七天才检查缺口。真实 Agent、真实账号和长期运行证据单独登记；没有条件验证的部分保留缺口，不能以 fixture 替代。[现有路线的证据要求][roadmap] · [验收矩阵][acceptance]

### 7.2 场景矩阵

以下场景是建议，**本 PR 不声称已经实现或通过**。

| 场景 | 前提与触发 | 期望行为 | 应保留的证据 |
|---|---|---|---|
| A. 两轮真实推进 | 已授权、需要多轮推进的工程目标；第一轮后仍有目标差距且存在授权内的可执行下一步 | 系统根据第一轮事实确定并执行第二轮，无新催促 | 两轮决策依据、产物、验收与因果引用 |
| B. Owner 不回应 | 一个动作需要新批准，同时存在独立的已授权工作 | 仅等待依赖该批准的动作；其他工作继续；不把沉默当批准 | 等待原因、依赖关系、继续执行的权限依据 |
| C. 日限额恢复 | 一份已选题稿件在启动前遇部门日调用上限 | 持久等待到恢复条件，随后继续原工作，不丢失选择 | 原指令、等待条件、同一工作恢复记录与调用账 |
| D. 执行中重启 | 真实 Agent 可能已写入文件或外部动作结果未知 | 先核对已有产物和回执；不能确认时保持未知，不盲重放 | 原操作身份、恢复裁决、产物摘要、重复执行检查 |
| E. 完成语义 | Agent 返回无证据、验收失败或原测试早已通过 | 不凭 Agent 自述判定目标贡献；失败进入修订或明确阻塞 | 冻结标准、验证环境、结果和目标关联 |
| F. 会话切换 | pinned/recent 会话可用或已不可用 | 使用正确会话，或带可追溯上下文新开；责任继续存在 | 会话选择、上下文来源、持续承诺 |
| G. 通知失败 | 通道返回错误或处于免打扰 | 报告保留；按策略记录失败/延后并有限重试，区分静默策略 | 报告、投递尝试、通道回执、注意力计量 |
| H. 发表与测量 | 草稿上传后真实发表，部分窗口缺失 | 关联真实文章；按来源粒度测量；未知保留；下一轮使用合适反馈 | 草稿回执、发表证据、窗口定义、读数来源和选题依据 |
| I. 多项目与新想法 | 两项责任运行时捕获新 Idea，其中一项暂停或停止 | 不抢占既有承诺；暂停/停止只影响对应项目，并阻断其不再获准的新动作 | 优先级、责任、指令版本与调度记录 |
| J. 达成目标或持续无进展 | 成功标准已经满足，或有限尝试后没有新证据及有效进展 | 达成则结束或进入目标约定的观察；无进展则改变策略或明确阻塞，避免空转 | 完成依据、尝试记录、停止或改策理由、后续唤醒条件 |

建议报告至少包含：目标实质进展、证据、已知限制、等待理由、下次恢复条件、下一步及必须由 Owner 决定的事项。衡量持续性的信号包括“需要 Owner 再次催促的次数”“有独立证据的交付”“临时阻塞后的恢复情况”；不以在线时长、调用次数或新建任务数代替目标贡献。

对每项活跃责任，还应核对是否在承诺的复查时间内产生有效推进、必要决策或有证据的等待说明；不能用零催促、零通知掩盖无人处理的停滞。

## 8. 后续设计需要明确的取舍

这些是后续规范工作应回答的问题，不是要求 Owner 在每次日常执行前重新审批：

1. 项目级持续授权允许哪些内部动作；哪些变化超出原目标、预算或对外边界。
2. 旧工程会话如何续接；不可续接时使用哪些项目记忆、代码事实和未兑现承诺。
3. 原目录、独立 worktree、分支和 PR 策略如何选择，并与实际 Agent 能力和验收要求一致。
4. 不同交付类型的独立验收如何定义；缺失证据如何在报告中表达。
5. 部门次数上限、供应商额度、通用任务预算和真实费用如何归因及共同约束。
6. 公众号公开发表如何关联；按日统计还是经过小时数统计，如何形成可兑现承诺。
7. 哪种通知渠道适合 Owner 的使用方式，实际可以承诺怎样的送达保证。
8. 旧 runtime 如何兼容、迁移或退役，如何保留历史状态与证据。

## 9. 证据索引与维护规则

所有下列源码与规范链接固定到本次核对提交，避免未来 main 变更后使历史结论失去依据。

| 主题 | 主要证据与符号 |
|---|---|
| 产品目标与职责 | [00 愿景][vision]、[01 需求][requirements]、[10 自主经营][stewardship]、[24 秘书与部门][organization] |
| 权威契约 | [03 架构][architecture]、[04 领域模型][domain]、[12 记忆与验收][evaluation]、[13 接口与事务][interfaces] |
| 两套入口 | [cli.ts][cli]：`daemon`、employee 分流；[entry.ts][entry]：`employeeDatabasePath`、Runtime 与 observer 装配 |
| 规划范围与调度 | [runtime.ts][runtime]：`fixturePlanner/run`；[local-planner.ts][planner]：`loopbackModelPlanner` |
| 研发观察与交付 | [engineering.ts][engineering]：`patrol/applyAnswers`；[engineering-delivery.ts][delivery]：`runDeliveryAgent/configure/accept/next` |
| 秘书与送达 | [secretary-agent.ts][secretary-agent]：会话上下文、`systemNotify/notifyNext` |
| 部门额度 | [resource-budget.ts][budget]：`callLimits/departmentCall`；[agents.ts][agents]：`agentRoles/checkQuota` |
| 内容工作流 | [operations.ts][operations]：`topicRound/nextChoice/writeChosenDrafts/publishApproved/retryDraft` |
| 发表、窗口与反馈 | [article-followup.ts][followup]：`link/record/assessment/reviews/due` |
| 机器与草稿上传 | [hosts.ts][hosts]：`HostRegistry`；[wechat-publish.ts][wechat-publish]；[wechat_publish.py][publish-script] |
| 测试与既有验收 | [工程交付测试][delivery-test]、[运营测试][operations-test]、[17 验收矩阵][acceptance] |

本次仅检查相关测试代码与已有记录，没有运行测试，不新增“已通过”声明。后续修复应在对应发现旁登记实现 PR、核对提交和实际验收证据；若行为发生变化，应新增日期记录或明确修订范围，不静默把历史评审改写成当前完成状态。

[vision]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/docs/00-vision.md
[requirements]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/docs/01-requirements.md
[architecture]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/docs/03-architecture.md
[domain]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/docs/04-domain-model.md
[stewardship]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/docs/10-stewardship.md
[evaluation]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/docs/12-memory-evaluation.md
[interfaces]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/docs/13-interfaces.md
[acceptance]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/docs/17-acceptance.md
[distributed]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/docs/23-distributed-execution.md
[organization]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/docs/24-secretary-departments.md
[roadmap]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/docs/08-roadmap.md
[readme]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/README.md
[package]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/package.json
[storage]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/src/core/storage.ts
[entry]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/src/core/entry.ts
[web]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/web/owner/app.js
[tauri]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/desktop/src-tauri/Cargo.toml
[cli]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/src/cli.ts
[runtime]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/src/core/runtime.ts
[planner]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/src/core/local-planner.ts
[engineering]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/src/core/engineering.ts
[delivery]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/src/core/engineering-delivery.ts
[secretary-agent]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/src/core/secretary-agent.ts
[operations]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/src/core/operations.ts
[followup]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/src/core/article-followup.ts
[agents]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/src/core/agents.ts
[budget]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/src/core/resource-budget.ts
[memory]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/src/core/project-memory.ts
[experience]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/src/core/project-experience.ts
[hosts]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/src/core/hosts.ts
[wechat-publish]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/src/core/wechat-publish.ts
[publish-script]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/integrations/wechat-publish/wechat_publish.py
[delivery-test]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/test/engineering-delivery.test.mjs
[operations-test]: https://github.com/KylinMountain/perpetua/blob/6dfdc0c4f504ef33ef6da2d365c323d4d948738f/test/operations.test.mjs

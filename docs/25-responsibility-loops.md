# 25 持续责任闭环的当前实现

更新日期：2026-12-04。本文保留设计评审 [PR #43](https://github.com/KylinMountain/perpetua/pull/43) 后的有限责任闭环及恢复契约，并同步后续代码已改变的工作区和完成条件。PR #46 的默认成员、具名验收、版本审批与实验室实现集中记录于 [27](27-team-implementation.md)。产品目标仍由 [愿景](00-vision.md) 和 [需求](01-requirements.md) 定义。

## 1 本次解决什么

部门承担一项工作后，应保存它的目标、进度和等待原因，并根据证据决定继续或停止。Agent 会话只是一次执行载体。本批实现把这一要求落在工程交付、内容稿件、文章测量与通知投递四条实际路径上。

| 评审问题 | 当前改动 | 主要证据 |
|---|---|---|
| F01 持续推进与上下文 | 有限工程续轮；实际传递会话；带来源的恢复上下文；成功即停 | [engineering-delivery.ts](../src/core/engineering-delivery.ts)、[engineering-context.ts](../src/core/engineering-context.ts) |
| F02 完成与验收混淆 | `done` 需要独立检查；没有检查为 `unverified` | [工程测试](../test/engineering-delivery.test.mjs) |
| F03 资源账本分叉 | 部门共享调用前置门禁，并将已知资源阻塞分类为可等待 | [resource-budget.ts](../src/core/resource-budget.ts)、[共享资源测试](../test/resource-budget.test.mjs) |
| F04 额度耗尽后稿件遗忘 | 持久化写稿/审稿阶段与 `retryAt`；跨日和重启继续原稿 | [operations.ts](../src/core/operations.ts)、[运营测试](../test/operations.test.mjs) |
| F05 通知失败丢重试 | feed 入队与游标同事务；每条通知有状态、尝试和退避 | [notification-delivery.ts](../src/core/notification-delivery.ts)、[通知测试](../test/notification-delivery.test.mjs) |
| F06 缺少独立审稿 | 冻结稿件与来源；单独审稿一次，报告交 Owner；Owner 决定是否返修；上传绑定 Owner 批准的版本 | [content-review.ts](../src/business/editorial/content-review.ts) |
| F07 上传与公开发布混淆 | 草稿上传回执和公开文章关联分别记录，标明证据强度 | [article-followup.ts](../src/core/article-followup.ts) |
| F08 小时窗口与日统计不匹配 | 新关联默认自然日窗口；保留历史小时窗口；同口径比较 | [运营测试](../test/operations.test.mjs) |
| F09 规范与实现漂移 | 更新架构说明、部门状态和 README；集中记录未完成能力 | 本文、[03](03-architecture.md)、[24](24-secretary-departments.md) |

F03 完成共同的前置检查和恢复语义。后续实验室复用通用 Reservation/Dispatch，但工程、内容的部门调用账本尚未全部合入；不能称为资源治理完全统一。

## 2 工程：一次确认、有限续轮、证据决定停止

### 授权范围

`POST /v1/engineering/scope` 接收 `projectId`、`goal`、可选 `check`，以及可选的：

```json
{
  "continuation": {
    "maxAttempts": 3,
    "expiresAt": 1796353200000
  }
}
```

时间戳只是字段示例，调用时必须替换为未来七天内的实际到期时间。`maxAttempts` 为 2–10，包含首轮调用；持续推进必须配置检查。没有 `continuation` 的旧请求仍只允许一次 Agent 调用。

此处的 scope 入口只保存提案和秘书确认卡，不替换已批准的工程范围；准备新目标不会停止现有工作。Owner 选择卡中的“继续推进”后才原子安装范围并进入执行队列。卡上显示目标、验收入口、最多调用数和到期时间。CLI `engineering-setup JSON_FILE` 与该 HTTP 入口使用同一契约；成员页明确提交及秘书派单使用 `/v1/engineering/dispatch` 直接执行授权范围，见 [27](27-team-implementation.md)。

工作台主动读取会显示全部当前可操作的确认卡，即使处于免打扰时段或通知额度为零。这个读取不会发送通知、修改投递记录或消耗注意力额度。

### 每轮实际执行

1. 检查项目状态、部门、版本、当前 scope 和到期时间。
2. 冻结检查入口文件的 SHA-256，运行已有 Node 测试。首轮前已经通过时零 Agent 调用结束，并明确说明这是既有结果；前一轮调用后复核才通过时，记为前一轮的交付。
3. 选明确指定或有效窗口内的会话，保持其所属执行工具和合法工作区；新的工作根据主目录修改、分支及在办会话判断是否需要独立 worktree。不能续接时使用新会话和带来源的上下文，不继承无关员工的私有会话。
4. 保存本轮上下文、Agent、会话、序号，然后执行一次调用。
5. 检查入口及受检产物版本一致、具名独立 QA 通过时，按工单要求进入 `done` 或必要的 Owner 评审；失败时仅在授权仍有效且次数未用尽时继续下一轮。

```mermaid
flowchart TD
  A["已批准的目标"] --> B["核对范围与已有检查"]
  B -->|"已通过"| D["验收通过，停止"]
  B -->|"仍未通过"| C["额度与调用次数检查"]
  C -->|"资源不足"| W["保存原任务，等待重查"]
  W --> B
  C -->|"允许执行"| E["Agent 执行一轮"]
  E --> V["独立检查产物"]
  V -->|"通过"| D
  V -->|"失败，授权仍有效"| B
  V -->|"次数用尽或结果未知"| S["停止并报告"]
```

当前验收绑定检查入口与受检产物摘要；外部环境、测试质量和未覆盖场景仍需维护者判断。约定检查通过不能证明全部产品目标或业务效果达成。执行可使用主目录或独立 worktree；自动 PR、合并和通用工具隔离仍未提供。

### 上下文与会话

[工程上下文](../src/core/engineering-context.ts) 保存项目版本、目标、未关闭承诺、治理记忆、近期部门报告、Git HEAD/分支/状态/短日志及前轮检查结果，并记录来源引用和摘要。它不会读取其他 Agent 的完整聊天记录，也不会扩大 Owner 的授权。

Codex、Claude Code、DSH 的续接参数由 [适配器](../src/core/engineering-delivery.ts) 实际传入，相应会话回执记录在 `engineering_delivery_attempts`。固定会话所属工具不可用时停止并报告，不悄悄切换工具继续旧会话。

### 恢复与完成

| 保存状态/事实 | 恢复行为 |
|---|---|
| `queued`，前轮有已保存失败检查 | 在同一目标和有限授权内进行下一轮 |
| `awaiting_resource` | 到时重新检查范围和资源，不先消耗调用 |
| 调用中断、服务重启 | 标记 `interrupted`，只运行已冻结检查核对现场；不自动重放 Agent |
| 调用返回但没有配置检查 | `unverified`，汇报产物待验证 |
| 历史 `done` 没有已保存的独立验收通过证据 | 升级为 `unverified`，保留原始证据和完成时间，不重新调用 Agent |
| 检查通过 | `done`，后续调度不再执行该交付 |
| 调用进行中项目被暂停、停止、移出研发部或目标被替换 | 取消调用，记为结果未知并阻塞 |
| 调用进行中项目有其他编辑（版本变化）或授权到期 | 本轮继续完成并验收；下一轮派发前按新版本和有效期重新判断 |
| 授权到期后才发现中断的调用 | 仍只运行冻结检查核对现场，不派发新调用 |
| 派发前项目版本或范围变化、过期、次数用尽或无法确认调用结果 | 阻塞并报告，等待新的明确处理 |

## 3 资源等待：保存原任务，区分调用前和调用后

[departmentCall](../src/core/resource-budget.ts) 统一检查项目可执行状态、部门每日调用上限和可用的供应商额度读取。检查供应商可能有异步等待，因此写入调用账本前会再次检查项目及每日限额。

仅调用前已知未启动的资源拒绝，使用 `DepartmentUnavailable(reason, retryAt)`。工程和稿件把它保存为等待。每日上限在 Owner 时区下一自然日边界重查，支持夏令时；供应商额度未知或耗尽时在缓存刷新间隔后重查，只读检查不会直接调用模型。

调用回调开始后，即使抛出相同错误类型，也会转换成普通执行异常并保留 `unknown` 调用记录，防止误判成“从未执行”而自动重放。错误后的 token 回执若可识别仍保存。

这些是调用次数上限：未配置上限即不限制次数；不是金额、token 或通用任务预算。Codex/Claude 的额度读取沿用本机 CLI；DSH 尚无供应商额度接口。真正外部配额恢复时间仍以随后读到的供应商状态为准。

## 4 内容：持久写稿、审稿一次、Owner 决定

每个步骤单独交代任务：每日选题说明写给谁和为什么值得写；写稿先说明题目、角度和要交的文件；改稿从现有正文起步，先给 Owner 原话和审稿意见；独立审稿先概括主线，再按必改、建议改列明确依据和改法。回执格式和排版安全检查仍是执行约定，不是写作任务。

`operations_draft_jobs` 保存原稿件 ID、目录、`write/review` 阶段、状态、等待原因、下次时间和修订次数。写稿结束后转到审稿；额度不足不会把原稿丢弃，也不会因为审稿等待而重新写稿。未知写稿或审稿结果需要显式 `retry-draft`；写稿重试保留旧目录另起目录。

项目暂停时，尚未开始的写稿或审稿保持待处理；写稿中暂停、但写稿随后正常完成时，已保存的稿件等待项目继续后再审稿。调用前异步额度检查期间发生暂停，也不会记录成未知执行。审稿已经交回报告时先保存报告，暂停期间暂不推进后续决定。

审稿是单独的 Agent 调用，默认由 `operations.reviewer` 指定 Codex，可在 Agents 设置中更换。写稿与审稿可以使用同一供应商的不同调用；独立性来自新调用和冻结输入，不声称模型判断绝对客观。Agents 设置里可以给「写稿」「审稿」各指定一个本机已装的 skill（`~/.agents/skills`，`POST /v1/agents/skills {role, skill|null}`），提示词就点名它；不指定时 agent 自己从 skill 列表里挑。

每次审稿冻结并保存：

- 选题、角度与来源 URL；
- `final.md`、可选 `final.wx.html`、`sources/` 文本快照；
- 来源摘要、整个评审包摘要，以及可上传包的摘要。

审稿人只看冻结的正文 Markdown 和信源，给 Owner 一份 Markdown 报告（结构、表达、对照来源的事实），不审排版，也不决定是否上传。运行回执必须以 JSON 声明本轮审稿 ID、评审包摘要和是否交齐报告。只有 ID 与摘要均一致、状态为 `completed` 且报告非空才采纳；短报告可以合法完成。空回复、自由文本报错、`incomplete` 或不匹配的回执都与正式报告分开保存，阻塞本轮，不生成上传决定。Owner 可对保留的原稿显式重审（`retry-draft`）。没有口述来源或 `sources/` 实际来源正文的稿件不送审。源码中规定材料大小、数量、目录深度和普通文件约束，拒绝符号链接来源。

独立审稿以 Markdown、冻结的来源文字和 Owner 口述为输入。服务只给审稿模型发送由 SHA-256 核对的内联文字，不发送文件路径、排版 HTML 或媒体，也不给文件、网络、执行、MCP、技能和发布工具。原始证据图目前没有受限输入通道。过大或不能解码的材料明确等待处理，不截断后冒充审完。当前只支持 Owner 明确选择的受限 Claude Code；DSH 和 Codex 没有已验证的同等工具约束，不会调用，也不偷偷换模型。详见 [ADR 004](adr/004-content-review-references.md) 的补充决定。

第一次独立审稿交齐报告后，Owner 才收到一个决定：按审稿意见改一版、推到公众号草稿箱（有排版版时）或先不发。选「改一版」，或者对秘书说要改（`revise-draft 稿件id [--note 原话]`），原写稿员工拿到审稿报告和 Owner 的原话改本篇。改完不再审稿，直接给 Owner 一个新的决定（推到草稿箱、再改一版或先不发）。Owner 可以一直要求再改，每次都不重审。如果在首次审稿交齐前就给了明确修改意见，编辑可先改，但改后的稿件仍须拿到首次完整的审稿回执才提供上传选项。改完的稿件和「交给 Owner」在同一事务里转到 `revision_finalization`；汇报写不进去或服务重启，就等 60 秒再交，不会把写好的稿件记成写稿失败，也不会重新写稿或审稿。上传前重新冻结核对稿件，并核对 Owner 批准的上传摘要和主机；批准后稿件又变了，就拿新版本再问 Owner 一次，同样不重审。

已进草稿箱的稿件仍可改稿。上传中的稿件和已登记公开文章回执（`article_links`）的稿件不能改。改完可以推送、再改一版或先放着。再推时用 `draft/update` 更新同一 `media_id`，汇报写明上传的版次和被覆盖的版次。只有微信返回 40007（未识别原草稿 ID）时才用 `draft/add`，并在汇报中说明另建了一条。选择先放着会保留上一版的草稿 ID 和上传回执。新版待推时仍可登记上一版的公开文章回执，登记后不再推送新版。

完整审稿报告保存在 `content_reviews`，文章页全文展示；给秘书的汇报只说审完了、报告在文章页，按部门报告的 1,000 字符上限截取。报告写入后，本地后续处理失败时保留报告，以 `review_finalization` 等待 60 秒后重试。重启后会核对稿件版本并复用已保存报告，不重新调用审稿器。旧版已保存的正式报告仍可查看，已有的 Owner 批准不变；没有本轮 ID 的历史报告不能触发新上传决定，也不能跳过改稿后的首次有效审稿；旧式自由文本不是新回执。

升级时，旧版本已经写好、但还没有上传记录的稿件会补做一次审稿；已经有上传决定的稿件（等待确认、已暂缓或上传失败）保持 Owner 原来的选择，只有 Owner 之后选择上传、而这篇还没有审稿报告时才先审稿。等待同一原因（额度、未配置 Agent）期间只在开始等待或原因变化时汇报一次。

若旧版本已经因报告错误留下“稿件 `written`、写稿作业 `blocked`”的组合，Owner 检查后显式 `retry-draft` 会保留目录和修订次数，对现有文件重新审稿；不会补造已经丢失的旧报告或自动重写。

DSH 写稿或以前已启动的 DSH 独立审稿的本地等待失败时，先找同一会话、同一尝试的退出记录。写稿已退出但没有可核实的完整稿件，就结清本次执行并释放工作目录，让其他稿件继续；本稿保留已有文件，仍为未完成，不自动重写、审稿或上传。取消、撤回来源、替换修订或撤销执行授权后收到与原轮精确匹配的退出证明，也只结清原执行，不采纳旧稿，不改变新修订。已退出的旧审稿没有可认领的报告时同样只结清运行，不算审完，不自动重跑。错轮次、只看到会话空闲或没有可核对退出记录，都不能据此释放目录。

断线后晚到的 DSH 回复，以及重启时已存在的原始回复，都用相同的冻结材料和工作目录证据核对。实验室信源被撤回时，同轮退出记录只能释放执行占用，不能采纳报告或推动旧稿。

审稿报告只说明审稿人读这个版本时看到的问题和建议，不是通过证明。来源快照由写作流程保存，系统没有在此阶段独立验证所有来源真实性，也不能证明稿件所有事实都已被覆盖。公开文章仍需要 Owner 的编辑判断。

### 素材库与自动选题是两条路

决定和取舍见 [ADR 006](adr/006-secretary-materials.md)。

- 每日自动选题只读最近 24 小时内还未用于选题的收录；选题卡的有效期只约束该轮确认。
- 老板主动问最近有什么可写，秘书用 `materials` 原样列素材库最近 12 条；继续看用 `materials --next`，按同一会话的上一页接着往前。只有点名找某个话题才用 `materials --query 关键词`。手动浏览不受选题卡、日期或使用记录影响；只分享链接不会触发选题。
- 老板想写一个已提到的主题，秘书先用 `materials --query 关键词 --lookup` 查库。能明确找到就交原链接与写作角度，找不准或找不到先说明；需要联网找材料时按老板的意思办。
- 老板明确选定后，秘书按已展示的清单序号（`--material-number`）或明确交代的素材编号（`--materials`）交编辑；多张清单有歧义时先问。沿用直链写稿和原消息防重，只交原链接及指定角度，不复制素材文件。
- 老板自己的观点或实践可以直接用口述要点开稿，不需要先给外链。编辑核实外部说法并保存实际引用的来源；纯口述稿按原话审，不虚构来源。两个入口均不上传或发表。

## 5 草稿上传、公开发表与测量口径

历史表 `operations_publications.state='published'` 保持兼容，实际含义仍是获得草稿箱 `mediaId`。对外 overview 新增 `phase`：

| phase | 含义 |
|---|---|
| `waiting_review` | 当前版本需要审稿 |
| `awaiting_upload_approval` | 等待 Owner 确认上传 |
| `uploading_draft` | 草稿上传中 |
| `draft_uploaded` | 收到草稿箱上传回执 |
| `public_published` | 已记录公开文章关联及依据 |
| `held` / `failed` | 暂缓或失败 |

`POST /v1/operations/article` 在原 `projectId/draftId/accountId/articleId/publishedAt/cohort` 上增加必需的 `evidence`。回执中的账号、文章 ID、发布时间与请求一致，`mediaId` 必须匹配该稿上传回执；发布时间不得晚于现在或早于草稿上传。

两种依据分别标记：

- `manual`：必需说明 `note`，记录为 `owner_attested`。工作台提供此入口，明确这是 Owner 的人工确认。
- `external`：引用 `wechat-read:<sequence>`，核对数据库中同 Owner、项目、公众号、发表日和文章 ID 的读取记录，保存其来源摘要，标记 `source_identity_verified`。这证明统计来源中存在该文章身份，不能证明草稿全文与公开文章完全相同。

示例结构（值均需替换为实际回执）：

```json
{
  "projectId": "wechat",
  "draftId": "actual-draft-id",
  "accountId": "official",
  "articleId": "123456789_1",
  "publishedAt": 1796259600000,
  "cohort": "技术实践",
  "windowPolicy": "calendar",
  "evidence": {
    "kind": "manual",
    "reference": "owner-confirmation:actual-reference",
    "receipt": {
      "accountId": "official",
      "articleId": "123456789_1",
      "publishedAt": 1796259600000,
      "mediaId": "actual-upload-receipt",
      "note": "在公众号后台核对公开文章与实际发布时间"
    }
  }
}
```

新关联默认按北京时间发表第 1、3、7 个自然日结束取累计阅读人数。例如 12 月 3 日下午发表，首个窗口结束于 12 月 4 日 00:00，并不声称已过 24 小时。接口保留 `hours=24/72/168` 作为兼容键，语义以 `windowKind`、`windowLabel`、`statDate` 和 `windowEnd` 为准。UI 使用窗口标签。

历史 6/24/72 小时窗口及读数保留，旧关联不会被伪造成已核验公开发表。工作台为历史关联补充依据时沿用原文章身份、发布时间、分组及 `elapsed` 窗口。显式 `elapsed` 模式仍可建立小时窗口；只有与日统计边界对齐的窗口可自动读取，其他窗口仍需精确口径补录。缺数据保留 `missing/unknown`，不填零；延迟日统计按小时有限补查。同类基线只比较相同窗口类别和长度，不混用自然日与滚动小时。

当前反馈还是同类中位数和待验证建议；没有随机分组、因果识别、统一收益目标或自动推广实验。

## 6 通知：游标负责入队，回执负责投递

通知扫描游标与新增 outbox 行在同一事务提交。队列状态持久保存，某条失败或简报尚在生成不会阻塞更晚的即时通知。

| 状态 | 表达的事实 | 后续 |
|---|---|---|
| `pending` | 尚待尝试，或已知失败后的等待 | 到 `nextAttemptAt` 再试 |
| `sending` | 已领取且尝试正在进行 | 等待回执或租约核对 |
| `accepted` | 系统适配器接受 | 不自动重投；不能推断用户已读 |
| `failed` | 永久错误或自动重试耗尽 | 可显式重试 |
| `unknown` | 超时/进程中断，可能已送达 | 人工核对，可显式重试且可能重复 |
| `suppressed` | 免打扰、关闭通知、空消息或决定已失效而主动跳过 | 保留记录，不自动补发 |

已知临时失败按 30 秒、2 分钟、10 分钟重试，一个周期最多 4 次尝试。每次尝试都有时间、结果和错误。系统命令错误向上传递；不支持的平台不再被算作成功。`PERPETUA_NOTIFY=0` 记录 `suppressed/disabled`，没有伪造成功回执。

即时决定在每次投递前重新核对当前状态。Owner 已回答或决定已过期时，记录 `suppressed/decision_not_open`；决定被新事实替代、实时汇报已移除时，沿用 `suppressed/empty`。这些跳过不会增加发送次数，失败后的自动重试也遵守同一规则。

首次初始化沿用不重放历史通知的策略。升级保留原游标；旧版本曾经忽略的失败没有可靠证据，迁移不会捏造新的历史回执。新队列不依赖 UI 常驻；未知外部结果不自动重放，因此不能宣称端到端恰好一次投递。

## 7 入口与迁移

| 用途 | CLI / API |
|---|---|
| 准备工程范围 | `employee engineering-setup FILE` / `POST /v1/engineering/scope` |
| 工程状态与最后一轮依据 | `employee engineering [PROJECT_ID]` / `GET /v1/engineering?projectId=...` |
| 稿件、审稿、上传和文章状态 | `employee operations` / `GET /v1/operations` |
| 已核对稿件后重试 | `employee retry-draft DRAFT_ID` / `POST /v1/operations/retry-draft` |
| 记录公开文章依据 | `employee article-published FILE` / `POST /v1/operations/article` |
| 补录精确窗口 | `employee article-window FILE` / `POST /v1/operations/window` |
| 通知状态 | `employee notifications` / `GET /v1/secretary/notifications` |
| 通知尝试历史 | `GET /v1/secretary/notifications/SEQUENCE/attempts` |
| 显式重试通知 | `employee retry-notification SEQUENCE` / `POST /v1/secretary/notifications/retry` |

上述 HTTP 入口沿用本机控制令牌和 Owner 作用域。重试请求不能直接发送通知、执行模型或越过新一轮范围检查。

[Storage migration 52](../src/core/storage.ts) 增加工程次数与等待字段、工程尝试表、稿件作业与审稿表、发表依据与窗口定义表、通知投递与尝试表。Migration 53 将没有独立验收通过依据的历史工程 `done` 改为 `unverified`；只有保存了检查入口、入口摘要及布尔值 `passed: true` 的记录继续表示验收通过。原始证据、完成时间和其他状态保留，不补造调用或回执。

升级前自动创建 `.before-v<首个待执行迁移>.*` 备份，并在事务提交前检查外键。v51 升级对应 `.before-v52.*`，已有 v52 对应 `.before-v53.*`，两条升级路径都会执行上述纠正。

本批不删除旧 runtime，也不迁移其 `state.sqlite`；新逻辑由 `employee start` 装配，存储在 `employee.sqlite`。旧可运行代码与新代码不能同时打开同一新版 Employee 数据库；旧版会拒绝未知 schema。

## 8 验证与还未证明的能力

可重复命令：

```sh
pnpm install --frozen-lockfile
pnpm test
node --check web/owner/app.js
```

测试通过临时 Git 仓库、真实 Node 测试子进程、真实磁盘 SQLite/重启、注入的 Agent/通知传输和虚拟时间验证状态转换；供应商调用协议另用本地假可执行文件验证实际参数。[真实 CLI 测试](../test/real-agents.test.mjs) 用本机安装的 Codex、Claude Code、DSH 及 daemon 的同一组参数执行工程交付、子目录会话续接，以及上述明确支持的独立审稿；它们消耗真实调用，只在 `PERPETUA_REAL_AGENTS=1` 时运行，未安装的工具跳过。迁移测试分别从真实前 51、52 个 SQL migration 构建旧数据库后升级，检查旧数据、完成状态纠正、备份、外键与完整性。

关键验证文件：

- [工程交付](../test/engineering-delivery.test.mjs) / [巡检](../test/engineering.test.mjs)：有限两轮、前轮反馈、成功零额外调用、实际 resume 参数、来源上下文、范围变化、重启只核对。
- [运营](../test/operations.test.mjs)：写稿与审稿分别跨日恢复、未知调用不重放、有限返修、版本绑定、真实文章关联与统计窗口。
- [通知](../test/notification-delivery.test.mjs) / [秘书](../test/secretary-agent.test.mjs)：发送进程退出、磁盘重启、游标事务、租约、并发领取、退避、免打扰、关闭与不支持平台。
- [共享资源](../test/resource-budget.test.mjs) / [迁移和 API](../test/responsibility-recovery.test.mjs)：时区日界和夏令时、异步前置检查后再验证、Owner 隔离、历史数据迁移。

本次环境未执行真实 Codex/Claude/DSH、Mac 系统通知或公众号上传，也没有长期无人值守运行证据。工作台脚本可做语法检查；浏览器回归需要安装 Chromium，本次环境的可执行文件缺失且下载被拒绝，未将浏览器交互列为已验收。

继续推进的工作包括：完全统一部门与通用任务资源账本；通用的目标自主拆分和工作选择；自动 PR／合并及 CI 证据；周报与更多运营渠道；独立验证来源获取及内容真实性；多项目长期运行试点。worktree 选择和实验室有限探索已实现，其真实运行质量及本期验证边界见 [27](27-team-implementation.md)，不能由有限闭环测试替代。

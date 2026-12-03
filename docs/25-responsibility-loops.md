# 25 持续责任闭环的当前实现

更新日期：2026-12-03。本文对应设计评审 [PR #43](https://github.com/KylinMountain/perpetua/pull/43) 后的第一批实现，记录可执行行为、恢复契约和验证边界。产品目标仍由 [愿景](00-vision.md) 和 [需求](01-requirements.md) 定义。

## 1 本次解决什么

部门承担一项工作后，应保存它的目标、进度和等待原因，并根据证据决定继续或停止。Agent 会话只是一次执行载体。本批实现把这一要求落在工程交付、内容稿件、文章测量与通知投递四条实际路径上。

| 评审问题 | 当前改动 | 主要证据 |
|---|---|---|
| F01 持续推进与上下文 | 有限工程续轮；实际传递会话；带来源的恢复上下文；成功即停 | [engineering-delivery.ts](../src/core/engineering-delivery.ts)、[engineering-context.ts](../src/core/engineering-context.ts) |
| F02 完成与验收混淆 | `done` 需要独立检查；没有检查为 `unverified` | [工程测试](../test/engineering-delivery.test.mjs) |
| F03 资源账本分叉 | 部门共享调用前置门禁，并将已知资源阻塞分类为可等待 | [resource-budget.ts](../src/core/resource-budget.ts)、[共享资源测试](../test/resource-budget.test.mjs) |
| F04 额度耗尽后稿件遗忘 | 持久化写稿/审稿阶段与 `retryAt`；跨日和重启继续原稿 | [operations.ts](../src/core/operations.ts)、[运营测试](../test/operations.test.mjs) |
| F05 通知失败丢重试 | feed 入队与游标同事务；每条通知有状态、尝试和退避 | [notification-delivery.ts](../src/core/notification-delivery.ts)、[通知测试](../test/notification-delivery.test.mjs) |
| F06 缺少独立审稿 | 冻结稿件、来源、标准；单独调用审稿；有限返修；上传绑定审稿版本 | [content-review.ts](../src/core/content-review.ts) |
| F07 上传与公开发布混淆 | 草稿上传回执和公开文章关联分别记录，标明证据强度 | [article-followup.ts](../src/core/article-followup.ts) |
| F08 小时窗口与日统计不匹配 | 新关联默认自然日窗口；保留历史小时窗口；同口径比较 | [运营测试](../test/operations.test.mjs) |
| F09 规范与实现漂移 | 更新架构说明、部门状态和 README；集中记录未完成能力 | 本文、[03](03-architecture.md)、[24](24-secretary-departments.md) |

F03 只完成共同的前置检查和恢复语义。部门调用账本仍未合入通用 Reservation/Dispatch；不能把本批改动称为资源治理完全统一。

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

设置范围只保存提案和秘书确认卡，不替换已批准的工程范围；准备新目标不会停止现有工作。Owner 选择卡中的“继续推进”后才原子安装范围并进入执行队列。卡上显示目标、验收入口、最多调用数和到期时间。工作台表单、CLI `engineering-setup JSON_FILE` 与 HTTP 入口使用同一契约。

工作台主动读取会显示全部当前可操作的确认卡，即使处于免打扰时段或通知额度为零。这个读取不会发送通知、修改投递记录或消耗注意力额度。

### 每轮实际执行

1. 检查项目状态、部门、版本、当前 scope 和到期时间。
2. 冻结检查入口文件的 SHA-256，运行已有 Node 测试。若已经通过，零 Agent 调用结束，并明确说明这是既有结果。
3. 选固定会话或窗口内的最近会话，使用该会话所属工具；没有可续接会话时使用研发默认 Agent。
4. 保存本轮上下文、Agent、会话、序号，然后执行一次调用。
5. 检查入口保持原样且 Node 测试确实有通过项、没有失败项时，记为 `done` 并停止。失败时仅在授权仍有效且次数未用尽的情况下继续下一轮。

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

检查入口的完整性约束只覆盖该文件；它引用的依赖、外部环境和测试质量仍需项目维护者负责。测试通过表示约定检查通过，不能据此证明全部产品目标或业务效果达成。执行在项目原目录进行，尚未新增独立 worktree、自动 PR 或通用工具隔离。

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
| 检查通过 | `done`，后续调度不再执行该交付 |
| 项目/范围变化、过期、次数用尽或无法确认调用结果 | 阻塞并报告，等待新的明确处理 |

## 3 资源等待：保存原任务，区分调用前和调用后

[departmentCall](../src/core/resource-budget.ts) 统一检查项目可执行状态、部门每日调用上限和可用的供应商额度读取。检查供应商可能有异步等待，因此写入调用账本前会再次检查项目及每日限额。

仅调用前已知未启动的资源拒绝，使用 `DepartmentUnavailable(reason, retryAt)`。工程和稿件把它保存为等待。每日上限在 Owner 时区下一自然日边界重查，支持夏令时；供应商额度未知或耗尽时在缓存刷新间隔后重查，只读检查不会直接调用模型。

调用回调开始后，即使抛出相同错误类型，也会转换成普通执行异常并保留 `unknown` 调用记录，防止误判成“从未执行”而自动重放。错误后的 token 回执若可识别仍保存。

这些是调用次数上限：未配置上限即不限制次数；不是金额、token 或通用任务预算。Codex/Claude 的额度读取沿用本机 CLI；DSH 尚无供应商额度接口。真正外部配额恢复时间仍以随后读到的供应商状态为准。

## 4 内容：持久写稿、独立审稿、绑定上传版本

`operations_draft_jobs` 保存原稿件 ID、目录、`write/review` 阶段、状态、等待原因、下次时间和修订次数。写稿结束后转到审稿；额度不足不会把原稿丢弃，也不会因为审稿等待而重新写稿。未知写稿或审稿结果需要显式 `retry-draft`；写稿重试保留旧目录另起目录。

审稿是单独的 Agent 调用，默认由 `operations.reviewer` 指定 Codex，可在 Agents 设置中更换。写稿与审稿可以使用同一供应商的不同调用；独立性来自新调用、冻结输入、验证响应和上传门禁，不声称模型判断绝对客观。

每次审稿冻结并保存：

- 选题、角度与来源 URL；
- `final.md`、可选 `final.wx.html`、`sources/` 文本快照；
- 固定版本的事实支持、选题范围、不确定性、可读性标准；
- 来源摘要、标准摘要、整个评审包摘要，以及可上传包的摘要。

审稿响应须引用同一评审包和标准摘要，逐项回答四项标准，并提供可在冻结来源中逐字找到、也存在于稿件中的论断证据。无有效来源、无引用、标准不全、未知/失败或摘要不匹配，均不能通过。源码中规定材料大小、数量、目录深度和普通文件约束，拒绝符号链接来源。

`revise` 最多自动返修一次，反馈进入原稿的下一次写作；再次失败或 `unknown` 停止。审稿等待或拒绝不会产生新的上传批准。通过后才生成 Owner 上传决定；上传前重新冻结核对稿件，并核对 Owner 批准的上传摘要和主机。稿件变化会转回审稿，并产生新的上传决定。

审稿证据证明“此版本通过了这次审稿，引用能对应保存材料”。来源快照由写作流程保存，系统没有在此阶段独立验证所有来源真实性，也不能证明稿件所有事实都已被覆盖。公开文章仍需要 Owner 的编辑判断。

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
| `suppressed` | 免打扰、关闭通知或空消息主动跳过 | 保留记录，不自动补发 |

已知临时失败按 30 秒、2 分钟、10 分钟重试，一个周期最多 4 次尝试。每次尝试都有时间、结果和错误。系统命令错误向上传递；不支持的平台不再被算作成功。`PERPETUA_NOTIFY=0` 记录 `suppressed/disabled`，没有伪造成功回执。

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

[Storage migration 52](../src/core/storage.ts) 增加工程次数与等待字段、工程尝试表、稿件作业与审稿表、发表依据与窗口定义表、通知投递与尝试表。历史主表和状态保留；升级前自动创建 `.before-v52.*` 备份，并在事务提交前检查外键。

本批不删除旧 runtime，也不迁移其 `state.sqlite`；新逻辑由 `employee start` 装配，存储在 `employee.sqlite`。旧可运行代码与新代码不能同时打开同一新版 Employee 数据库；旧版会拒绝未知 schema。

## 8 验证与还未证明的能力

可重复命令：

```sh
pnpm install --frozen-lockfile
pnpm test
node --check web/owner/app.js
```

测试通过临时 Git 仓库、真实 Node 测试子进程、真实磁盘 SQLite/重启、注入的 Agent/通知传输和虚拟时间验证状态转换；供应商调用协议另用本地假可执行文件验证实际参数。迁移测试从真实前 51 个 SQL migration 构建旧数据库后升级，检查旧数据、备份、外键与完整性。

关键验证文件：

- [工程交付](../test/engineering-delivery.test.mjs) / [巡检](../test/engineering.test.mjs)：有限两轮、前轮反馈、成功零额外调用、实际 resume 参数、来源上下文、范围变化、重启只核对。
- [运营](../test/operations.test.mjs)：写稿与审稿分别跨日恢复、未知调用不重放、有限返修、版本绑定、真实文章关联与统计窗口。
- [通知](../test/notification-delivery.test.mjs) / [秘书](../test/secretary-agent.test.mjs)：发送进程退出、磁盘重启、游标事务、租约、并发领取、退避、免打扰、关闭与不支持平台。
- [共享资源](../test/resource-budget.test.mjs) / [迁移和 API](../test/responsibility-recovery.test.mjs)：时区日界和夏令时、异步前置检查后再验证、Owner 隔离、历史数据迁移。

本次环境未执行真实 Codex/Claude/DSH、Mac 系统通知或公众号上传，也没有长期无人值守运行证据。工作台脚本可做语法检查；浏览器回归需要安装 Chromium，本次环境的可执行文件缺失且下载被拒绝，未将浏览器交互列为已验收。

继续推进的工作包括：统一真实部门与通用任务资源账本；以项目目标自主拆分和选择新工作；自动独立 worktree/PR/CI 证据；周报与实验室；独立验证来源获取及内容真实性；多项目长期运行试点。它们不能由本批有限闭环测试替代。

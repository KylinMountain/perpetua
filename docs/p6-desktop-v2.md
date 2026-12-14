# P6 桌面改版：秘书与部门

本文是桌面工作台改版的实现规格，供实现者（包括 Codex）按阶段落地。组织形态与行为规则见 [24 秘书与部门](24-secretary-departments.md)。设计稿在 [assets/desktop-v2](assets/desktop-v2/)：每个页面有一个可直接在浏览器打开的静态 HTML 和一张截图。设计稿里的数据都是示例。

## 0 背景与范围

现有桌面是 Tauri 壳加载 daemon 提供的 Owner 工作台（`src/core/owner-dashboard.ts`，默认 `http://127.0.0.1:7431/`）。现有工作台按「项目 + 收件箱 + 详情」组织，信息密、风格重，并且要求 Owner 手动操作。本次改版：

- 用新的信息架构替换现有工作台页面：秘书、研发部、运营部、实验室、设置。
- 保留现有登录方式（控制令牌）、控制 API、确认流程和 Tauri 壳。
- 不引入 IM 渠道。桌面就是 Owner 的唯一入口。

不在范围内：远程访问、移动端、多 Owner。

前置依赖：项目发现、目录设置和会话固定的接口在 [PR #32](https://github.com/KylinMountain/perpetua/pull/32)（`/v1/project-discovery`、`/v1/workspace-settings`、`/v1/projects/:id/session-pin`）。研发部页面和设置页的「项目来源」需要它先合并。

## 1 信息架构

左侧栏固定，从上到下：

1. 秘书（首页），右侧显示待你决定的数量
2. 分组标题「部门」
3. 研发部，右侧显示推进中项目数
4. 运营部，右侧显示渠道数
5. 实验室，右侧显示进行中的想法数
6. 底部：设置

MUST NOT 在侧栏或首页显示 Agent、额度、机器等底层信息。它们只在设置里，或者在相关事项中顺带出现，例如「Codex 额度只剩 18%」或「写稿 · Claude Code」。

路由使用 hash：`#/secretary`（默认）、`#/dev`、`#/ops`、`#/ops/<channelId>`、`#/lab`、`#/settings`。

## 2 视觉规范

浅色、安静、少颜色。具体取值以设计稿为准：

| Token | 值 | 用途 |
|---|---|---|
| `--bg` | `#f7f6f2` | 页面底色 |
| `--side` | `#efede7` | 侧栏 |
| `--surface` | `#ffffff` | 卡片、选中的侧栏项 |
| `--line` | `#e7e5de` | 边框、分隔线 |
| `--ink` | `#22231f` | 正文 |
| `--muted` | `#75766f` | 次要文字 |
| `--accent` | `#2d5b4f` | 主按钮、链接、选中态 |
| `--accent-soft` | `#ecf1ee` | 标签底色、进行中步骤 |
| `--attn` / `--attn-bg` | `#94600f` / `#fbf1df` | 只用于「需要你」 |

- 字体：Inter + Noto Sans SC，正文 14px，行高 1.6；页面标题 17px，页内大标题 22px。
- 圆角：卡片 14px，按钮和输入框 8px，标签 6px。
- 侧栏选中项：白底加轻阴影，不使用整块深色。
- 琥珀色只给需要 Owner 决定或确认的东西。其他状态用 accent 或灰。
- 窗口宽度 ≥ 1200px 时三栏（侧栏、主区、右栏）；窄于此时右栏折叠到主区下方。

## 3 页面

每个区块标注数据来源：「现有」为已有接口；「新增」需要后端在对应阶段提供。接口未就绪时，区块显示空状态和一句说明，MUST NOT 显示假数据。

### 3.1 秘书（首页）

设计稿：`assets/desktop-v2/secretary.html`

- 主区是一个对话流，从上到下按时间排列：
  - 早报和日报消息（新增：秘书汇报；P6.2 之前可以用现有 `/v1/briefs` 和 `/v1/attention` 组合出一条简报）。
  - 部门的 `decision` 汇报，渲染为决定卡（P6.2 之前用现有 `/v1/inbox` 中待决定的事项）：
    - 标签写「部门 · 项目」，例如「运营部 · 公众号」。
    - 一句话问题，加上「谁报上来的」，例如「运营部 07:30 报上来的」。
    - 一般 2 到 4 个选项（选题候选最多 12 个），以文字列出，每个选项写明代价；Owner 在对话里跟秘书说选哪个，不在卡片上点。
    - 推荐项默认高亮。
  - Owner 的消息，右对齐。
  - 秘书的回执，例如「交给运营部了」，附流程进度条（步骤名 + 执行 Agent；已完成、进行中、等你、未开始四种状态）。
- 底部输入框：placeholder 为「派个活、问个进展、记个想法…」。提交走现有 `/v1/owner-messages`；有副作用的动作沿用现有确认对话框（`/v1/owner-messages/confirm`）。
- 右栏「今天」：今天的汇报节奏和待办时间线，例如早报 ✓、等你选题、15:00 初稿交审、21:00 日报。
- 右栏「进行中」：每行包括部门 · 项目、事项、步骤 · Agent · 时长，以及「打开」。「打开」见 4.2。

### 3.2 研发部

设计稿：`assets/desktop-v2/dev.html`

- 页头：「研发部」，副标题「把想法做出来，持续往前推，别烂尾」，右侧注明「项目从你设置的目录自动同步」。
- 项目列表参考 Orca 和 Multica：只把有动静的项目放在上面，安静的折叠起来，不再用每行都填「暂无」的表格。
  - 上方按「需要你 → 刚完成 → 进行中」排序，同一类里按最近会话排序。
    - 需要你：工程交付在等评审或确认、执行被中断或被阻塞。这里只放「去秘书处处理」的链接，决定统一交给秘书。
    - 刚完成：72 小时内验收通过或产出待验证。
    - 进行中：正在执行、排队或等额度，项目处于推进中，或 24 小时内有会话。
  - 每行：项目名和类别、一段话的进展（工程交付目标和状态、简报里的验收和承诺、最近会话，只写有的）、目录、会话入口（Agent · 时间 · 打开）。
  - 数据：项目和会话来自项目发现（`/v1/project-discovery`）；进展来自工程交付（`/v1/engineering`）和项目简报（`/v1/briefs`）。
  - 其余项目折叠成「其余 N 个项目安静」，按上次会话时间排序。已设为不再推进的项目也在这里。
  - 再往下：「另外 N 个目录只看不动」。这些是发现到但还没导入的目录。
  - 还没有 PR 和分支数据，暂不显示。
- 右栏：本周数据（各类项目数、PR 数、花费），以及研发部规则摘要，链接到设置。

### 3.3 运营部

设计稿：`assets/desktop-v2/ops.html`

- 页头：「运营部」，副标题为本月收益与目标。
- 渠道卡一行：公众号、B 站、微信小游戏、抖音（未开始，半透明），最后是「+ 添加渠道」。每张卡显示一个主指标和一行次要指标。公众号数据用现有 `/v1/publication-reach` 和 `/v1/wechat/*`；其他渠道在接入前显示「还没接数据」。
- 选中渠道后，下方是该渠道的内容流水线，四列：
  - 选题库：注明「秘书每天从 KnowLeaf 补充」。
  - 在做：显示进度条和「打开会话」。
  - 等你确认：琥珀色，带「预览后发布」和「打回」。
  - 已发布：显示 72 小时数据，并与同类比较。
- 右栏：选中的已发布内容的复盘。
  - 包括三个指标与同类基线、累计曲线、事实/推测/不知道三类结论，以及「下一篇试一个变化」（试 / 换个思路）。
  - 「不知道」MUST 原样显示，不得补全。

### 3.4 实验室

设计稿：`assets/desktop-v2/lab.html`

- 页头：「实验室」，副标题「想法先在这里试，靠谱了再交给研发部或运营部」，右侧显示每周试验预算。
- 顶部是记想法的输入框（现有 `/v1/ideas`）。
- 四列看板：想法、调研、验证、等你拍板（琥珀色，带「转研发部」和「先放着」）。
- 底部一行：已转正 N 个、搁置 N 个。

### 3.5 设置

设计稿暂用旧版（`assets/desktop-v2/settings-old.html`），按下列分组实现，视觉遵循第 2 节：

- 项目来源：添加或移除目录；显示每个目录下的项目数和「自动同步 · 刚刚」；新项目出现时自动加入「安静」或先问我。现有：`/v1/workspace-settings`，见 PR #32。不提供手动扫描按钮。
- 部门：研发部巡检时间、停滞阈值、会话续接窗口（默认 7 天）；运营部各渠道的时间表与流程（新增）。
- 汇报：早报、日报、周报的时间，免打扰时段，每天打扰上限（现有 `/v1/attention`）。
- 授权：每个动作「直接做 / 先问我 / 不允许」。对外动作（合并、发布、发消息）只能选「先问我」或「不允许」。
- Agents：Codex、Claude Code、DSH 的可用状态与额度，以及每个部门、每个步骤用哪个 agent（见 P6.3 的「Agent 设置」）。
- Skills：扫描 `~/.agents/skills`，列出 agent 可用的 skill 的名字和描述；SKILL.md 有问题时提示。只读，不改目录。
- 基础设施：Perpetua 能用的机器（本机 + 通过 SSH 加入的主机），见 P6.3 的「基础设施」和 [22](22-infrastructure.md)。
- 渠道账号：公众号接入（现有 `/v1/wechat/setup`）。

## 4 交互规则

### 4.1 通用

- 所有改变状态的操作沿用现有确认流程；对外动作 MUST 显示确认对话框。
- 数据加载失败时，显示具体原因并提供重试，不清空已有内容。
- 页面每 30 秒轮询一次，或在窗口获得焦点时刷新。事件流接口就绪后改用 `/v1/events`。

### 4.2 打开会话

「打开」让 Owner 直接跳到对应的 Agent 会话：

- P6.1：弹出可复制的续接命令，例如 `cd <cwd> && claude --resume <sessionId>`、`codex resume <sessionId>`，DSH 用对应命令。
- 后续：由 Tauri 壳提供命令，在 Terminal 中执行上述命令。需要在 `tauri.conf.json` 中最小化授权，并单独评审。

## 5 技术约束

- 新工作台的静态资源 SHOULD 放在 `web/owner/`（`index.html`、`app.css`、`app.js`，原生 ES modules，不引入前端框架和打包器），由 daemon 在现有地址提供，并在 `package.json` 的 `files` 中加入 `web`。如需框架或构建步骤，先写 ADR。
- 保留 `owner-dashboard.ts` 中令牌在页面会话内使用、断开即清除的行为。
- Tauri 壳只允许回环地址的导航，保持不变。
- 不新增运行时依赖。

## 6 实施阶段

每个阶段一个 PR，带测试和截图。

### P6.1 新外壳与现有数据

- 实现侧栏、路由、视觉规范、登录，以及五个页面的布局和空状态。
- 把已有接口接到对应区块：
  - 秘书：`/v1/inbox`、`/v1/briefs`、`/v1/attention`、`/v1/owner-messages`。
  - 研发部：项目发现（依赖 PR #32 合并）。
  - 运营部：`/v1/publication-reach`。
  - 实验室：`/v1/ideas`。
  - 设置：`/v1/workspace-settings`、`/v1/attention`、`/v1/wechat/setup`。
- 秘书首页先支持选定项目后的四类动作：暂停、恢复、设置预算和调整优先级。想法在实验室记录。
- 模拟发布可从秘书页或运营页预览、审批或打回。工作台首次读取最近 100 条历史，后续按游标加载新增记录。项目发现仅在研发部或设置页按五分钟间隔同步，目录、导入或固定会话的改动立即同步。
- 移除旧工作台页面。旧页面中仍有用的操作（公众号接入、确认对话框）迁移到新位置。
- 验收：
  - 涉及工作台页面的现有测试（`test/owner-messages.test.mjs`、`test/wechat-article-reader.test.mjs`）改写后通过。
  - 新增测试：每个路由都能渲染，空状态正确。
  - 浏览器中 1440 和 1200 两种宽度截图，与设计稿对照。

### P6.2 部门汇报、项目指令与秘书简报（后端）

- 新增存储迁移、命令和接口，规则见 [24](24-secretary-departments.md) 第 4、5 节：
  - 部门汇报：`GET /v1/department-reports`，部门通过内部命令写入。
  - 项目指令：`POST /v1/projects/:id/directives`。
  - 秘书简报：`GET /v1/secretary/feed`，按时间返回早报、日报、决定卡和回执。
- 秘书早报和日报按设置的时间生成，只汇总已有汇报和证据。
- 首页改用 `/v1/secretary/feed`。
- 验收：
  - 重复汇报会被合并。
  - 事实变化后，旧的决定请求失效。
  - `stop` 之后部门不再唤醒该项目。
  - 免打扰时段和每日打扰上限生效。

P6.2 接口约定

- 部门通过 daemon 内部的 `reportFromDepartment(ownerId, report)` 写入。稳定的 `factKey` 标识同一项目内的同一事项，`causationId` 标记本轮来源。同一事实的重复汇报复用原报告 ID，事实更新则使旧选项失效。
- `GET /v1/department-reports?after=<sequence>` 查看汇报及其当前状态。`GET /v1/secretary/feed?after=<sequence>` 获取按序可翻页的简报、即时汇报和指令回执。工作台刷新最近 100 条秘书记录的当前状态，并保留更早的待决定事项。
- `POST /v1/projects/:id/directives` 接收 `{ version: 1, commandId, expectedVersion, directive }`。选择方案须提供 `sourceReportId` 和 `payload.optionId`。界面在提交前确认，服务端复核项目版本、报告有效期和可选项。项目指令历史可以通过同路径的 `GET` 读取。
- 早报与日报使用注意力设置的时区，默认 08:30 和 21:00。即时汇报与原注意力提示共用每日上限。超过上限的报告进入下一次简报。免打扰期间暂停投递，开窗后生成仍适用的简报。过期决定以搁置为安全默认，最多在下一份早报重提一次。
- `stop` 持续禁用项目唤醒，Owner 可通过 `continue` 重新开启。指定结束时间的暂停由 daemon 到期恢复，条件文字保留在指令中供 Owner 或后续部门经营轮次核对。

### P6.3 运营部 · 公众号每日选题

- 运营部渠道配置：时间表和工作流步骤。
- 每天 07:30 读取 KnowLeaf 阅读记录，借 Claude Code 把值得写的方向全部列成候选（最多 12 个）并标出推荐的 1 到 3 个，没写成候选的收录写明原因，生成 `decision` 汇报。
- Owner 选题后，按流程推进写稿、审稿、排版，停在「Owner 确认」。真正发布单独开 PR，并评审发布机方案。
- 验收：
  - 从定时触发到首页出现选题卡，再到选题后进入写稿，全程有审计记录。
  - KnowLeaf 不可用时报 `blocked`，不编造选题。

P6.3 第一段（已实现）：从推入记录到初稿，由 Perpetua 自己跑完。

- 采集与选题分离：采集端（例如 KnowLeaf）把 Owner 转发、收藏、分享的内容推给 Perpetua，Perpetua 只读自己库里的记录。
- 老板发链接过来直接要写（「这篇可以写」）：`collect 链接1 链接2 … --write [--title 标题] [--angle 角度] [--note 他的原话] [--project 项目]`。几条链接是同一篇的素材，一次性开一张稿单（`operations_owner_briefs` 存标题、角度、链接和原话），写稿员工拿着这些链接直接写，写完照常独立审稿后交老板；中间没有选题、没有候选要挑，也不问提纲。
- 老板只是分享链接、没说写不写：`collect 链接…`（不加 `--write`）记录收录（`source=owner`）并留下持久选题请求，daemon 恢复或部门空闲时接着跑。重复分享同一个链接只更新原收录的标题或正文。秘书只在请求受理后才答复「已安排」。
  - `POST /v1/reading-signals`：参数 `{signals:[{source, externalId, action, url, title?, text?, occurredAt}]}`，每批最多 500 条，整个 JSON 请求体最多 80 MiB。正文去掉首尾空白后完整保存。同一条记录重复推送时，用新提供的标题和正文更新原记录。验收时重复推送一篇超过 20,000 字且请求体大于 128 KiB 的文章，按日查询应仅有一条对应记录，正文与原文一致。
  - `GET /v1/reading-signals?day=`：按 Owner 时区查某一天的记录。
  - KnowLeaf 的适配在采集端，不在 daemon 里：`perpetua employee push-knowleaf KNOWLEAF_DB` 读取 KnowLeaf 收件端的库，再通过上面的接口推入。
- 运营部时间表：`POST /v1/operations/schedule {projectId, time:"HH:MM"|null}`（CLI：`schedule-topics PROJECT_ID HH:MM|off`）。
  - 按 Owner 时区每天到点跑一轮：到点前重启不提前跑，到点后重启补跑当天这一轮；同一本地日期只跑一次。读取实际开跑前 24 小时内、本项目尚未用于选题的收录，包含正好 24 小时的条目。成功汇报时逐条记下已消费的收录；运行中新增的条目在后续轮次开跑时重新判断是否在窗口内。
  - 选题用哪个 agent 在设置里选（见下面的「Agent 设置」）。选题结果记为运营部的 `decision` 汇报，`urgency` 为 `now`。agent 没给出可用结果时，记一份 `blocked` 汇报。
  - 手动触发用 `topics 项目` 或 `POST /v1/operations/wechat-topics {projectId}`，也读取开跑前 24 小时。超时的原始记录仍可按日查询；每个项目首次检测到超时未消费收录时发一条说明。
  - 当天这一轮被误跳过或需要重跑时，管理员用 `catch-up-topics 项目` 或 `POST /v1/operations/wechat-topics/catch-up {projectId}` 手动补跑当天定时轮；当天定时轮已存在时返回 `duplicate`，不会重复出选题。
- 写稿：Owner 在秘书页选定选题后（`choose` 指令），运营部用设置里给「写稿」选的 Claude Code、Codex 或 DSH 写稿。
  - 稿件详情在正文出现前也显示原选题或写作委托、原始链接。只有上一轮已核实退出、未交完整稿时，才显示「重试这张稿单」；工作列表只链接到详情；在详情确认后，该操作绑定打开时的状态，沿用同一张稿单，优先用保留的完整稿继续审稿，否则排一轮写稿。「重新读取正文」只读取文件，不会启动写稿。验收：从一张没有正文的稿单进入，分别核对可重试和退出未核实两种状态，确认重试后没有新开稿单。
  - 用的是 Owner 本机的 skill（放在 `~/.agents/skills`：Codex 和 DSH 原生读这个目录，Claude Code 通过 `~/.claude/skills` 里的软链接读到）和浏览器工具写稿：Agents 设置里给「写稿」指定了 skill 就用它，没指定就由 agent 自己从 skill 列表里挑。稿件写在项目目录的 `drafts/<日期>-<选题>/` 下写稿，产出 `final.md` 和 `final.wx.html`。
  - 写完报 `result`，失败或没生成 `final.md` 报 `blocked`。都不会发布。
- Agent 设置：`GET /v1/agents`、`POST /v1/agents/assignments {role, agent|null}`、`POST /v1/agents/quota-refresh`。
  - 可配的步骤：秘书、运营部「选题」「写稿」、研发部「新会话」、实验室「想法验证」。目前每一步都可以选这三个 agent。DSH 没有真浏览器工具，写稿时只能用网页搜索和 HTTP 抓取采集信源，拿不到需要登录或脚本渲染的页面截图。
  - 默认：秘书用 DSH，研发部新会话用 Codex，其余用 Claude Code。目前只支持这三个 agent，以后再加。
  - 研发部的配置只是默认值。项目有可续接的会话（固定的或续接窗口内最近的）时，就在原会话里接着做，用那个会话自己的工具（Claude Code、Codex 或 DSH），研发部页面会标出来源。只有没有会话或会话已超出续接窗口时，「新开会话」才用这里选的 agent。
  - 选题和写稿按设置执行，研发部的设置决定新开会话的命令。秘书已接上 agent（见 P6.5）。想法验证还没有自动执行，它的设置先保存，界面注明「想法验证上线后生效」。下拉框只列 agent 名称，本机找不到的标「本机未找到」并不可选；额度只在上方 agent 列表里显示。
  - 可执行文件：先看 `PERPETUA_AGENT_CLAUDE_BIN`、`PERPETUA_AGENT_CODEX_BIN`、`PERPETUA_AGENT_DSH_BIN`，没有就在 `PATH` 里找，再找已安装应用包里自带的 CLI：DeepSeek Harness 的 `Contents/Resources/runtime/cli/bin/dsh`，ChatGPT 的 `Contents/Resources/codex-cli/bin/codex`。选中的 agent 本机找不到时，选题返回 `unavailable`，写稿报 `blocked`。
  - DSH 会话由 DeepSeek Harness 桌面应用管理：它的 `desktop` profile 只能由应用启动，应用也只支持 `dsh://open` 这一个深链（把窗口调到前台）。所以研发部页面对 DSH 会话不生成 `dsh tui --resume` 命令，而是给出 `open 'dsh://open'`，并提示项目目录和会话 ID，由 Owner 在应用里继续。
  - DSH 自动执行用 `dsh --profile headless --patch <补丁> --json -`，任务从 stdin 读入，最后一行 `{type:"final", reason:{kind:"completed"}, text}` 就是结果；加 `--session-id` 可以续接已有会话。DSH 自带的 `headless` profile 关掉了本地凭据插件（`credentials: disabled: true`），默认只认环境变量 `DEEPSEEK_API_KEY`。Perpetua 每次运行都带一个补丁把它重新打开，这样直接用 Owner 在桌面应用里存的凭据，Perpetua 不接触 key。已在本机验证：单次任务、续接会话，以及用 DSH 对 11 月 25 日的 15 条收录出选题，都能跑通。
  - 额度：Claude Code 读 `claude -p /usage`，Codex 读 `app-server` 的 `account/rateLimits/read`，都显示 5 小时和本周两个窗口。这两种读取都不消耗模型调用。看板的额度读数最多每两分钟刷新一次；每次实际后台 Codex 调用另做新读取，不复用看板缓存。Codex 账号不能用时（例如工作区额度用完）单独标出。DSH 不显示额度。
- 基础设施：`GET /v1/hosts`、`POST /v1/hosts {alias, label?, note?}`、`POST /v1/hosts/check {alias}`、`POST /v1/hosts/remove {alias}`。
  - 主机是 Perpetua 自己的资产，不属于某个部门。列表第一行固定是本机（Perpetua 所在的机器），其余是 Owner 按 `~/.ssh/config` 里的别名加入的主机（例如 `aliyun`）。设置页每台机器一张卡片（在线状态、地址、系统、用途），点「添加主机」弹窗，从 ssh 配置里列出还没加入的别名供选择（`User git` 或 GitHub/GitLab/Bitbucket 这类 git 远端不列），也可以填配置里没有的主机名。
  - Perpetua 只保存别名、名称和用途说明。地址、用户和密钥仍由 ssh 按 Owner 的配置解析；接口返回的地址只有 `用户@HostName`，不含密钥路径。`PERPETUA_SSH_CONFIG` 可改读取的配置文件。
  - 别名只接受字母、数字和 `._-`，且不能以 `-` 开头，避免被 ssh 当成选项。检查连接跑 `ssh -o BatchMode=yes -o ConnectTimeout=8 -- <别名> 'uname -sm; hostname'`：不弹密码、不改远端，结果（可连接/连不上、主机名和系统，或 ssh 的报错）记在主机上。
  - 目前只登记和检查。之后 agent 可以选在哪台主机上运行，写完的稿子也可以推到某台主机（例如阿里云发布机）上执行发布。
- 发布到草稿箱：稿件写完先审一次稿，审完的汇报是一个 `decision`：「按审稿意见改一版」「推到公众号草稿箱」（有排版版 `final.wx.html` 时）或「先不发」。改完不再审稿，再问 Owner 一次。只有 Owner 选了推送才会上传。
  - 每个项目在设置的「部门」卡片里选一台发布主机（`POST /v1/operations/publish-host {projectId, host|null}`），主机必须已登记在「基础设施」里。发布主机的固定 IP 要在公众号接口白名单里，凭据放在那台机器的 `~/.perpetua/wechat.env`（`WECHAT_APP_ID`、`WECHAT_APP_SECRET`，权限 600），不经过 Perpetua。
  - 本机先整理稿件：把 `final.wx.html` 里引用的本地图片和内嵌的 base64 图片拆成文件。公众号正文图片只收 1MB 以内的 PNG/JPEG，超出或其他格式在 macOS 上用 `sips` 转成 JPEG。整理结果连同 `integrations/wechat-publish/wechat_publish.py` 打成 tar，经 `ssh -o BatchMode=yes` 送到发布主机的 `~/.perpetua/publish/<稿件>/` 并运行。
  - 脚本只用 Python 标准库：`stable_token` 取 token（不会让同一账号其他工具的 token 失效），`media/uploadimg` 上传正文图片并替换地址，`material/add_material` 上传封面（默认第一张图），最后 `draft/add` 新建草稿。只进草稿箱，不群发；群发仍由 Owner 在公众号后台操作。
  - 结果记在 `operations_publications`（`waiting`、`publishing`、`published`、`held`、`failed`）。成功给秘书一份 `result`。失败（还没选发布主机、连不上、远端执行出错、超过 10 分钟没结束）不会把稿件卡死：秘书收到一个新的决定「第 N 次推送没成功：原因，要重新推送吗？」，选重新推送就再跑一次。服务重启时正在发布的记录也走同样的询问，不自动重试，因为草稿箱里可能已经有这篇。
  - 错误归类：ssh 退出码 255 报「连不上发布主机」，其他非零退出码报「发布主机上执行失败」并带上远端最后一行输出。脚本在上传任何图片之前先估算正文长度（每张图按公众号图片地址的长度计），超过 2 万字符直接拒绝，不留下多余的素材。
  - 从基础设施里移除一台主机时，用它发布的项目一并清空发布主机，需要重新选。
- 尚未实现：
  - KnowLeaf 扫描器适配 X 新页面、保存正文，并自动推送。
  - daemon 重启时，正在写的稿件不会自动续写。

### P6.4 研发部每日巡检

- 已实现（`src/core/engineering.ts`）。巡检每天当地 07:45 之后跑一次，在 08:30 早报之前。它只读 Owner 自己的会话记录和 git，不跑 agent。
  - 范围：归研发部或还没归部门的项目。推进中和安静的都看，暂停和不再推进的跳过。
  - 过去一天有会话或提交的项目，生成一条 `result`（digest）。内容包括提交次数、最近在哪个工具的会话里、未提交文件数和分支。
  - 已创建至少 3 天的推进中项目，如果最近 3 天没有会话或提交，生成一条 `stalled` 决定。选项有三个：继续推进、暂停 7 天、不再推进。
    - 同一项目 3 天内不会重复问。
    - 安静的项目从不催。
  - Owner 的回答由巡检按回答时的项目版本落实：暂停（回答后 7 天到期）或停止。已配置研发范围时，可选择继续并启动受控交付。其他项目等下一个 3 天窗口再看。
- 还没做：PR 和 CI 状态。
- 已配置目标的项目可以授权研发部的 agent 直接在项目里推进，并用验收测试独立验收，详见下文。未配置范围的项目继续使用巡检提醒。开 PR 由 Owner 决定。
- 验收：标记为「不再推进」的项目被跳过；停滞 3 天的项目在早报中出现，并带选项。

### P6.5 常驻秘书

秘书是 Owner 沟通最多的角色，一直在线（`src/core/secretary-agent.ts`）。它用设置里给「秘书」选的 agent，默认 DSH。

- 一个长期会话。
  - 每次都续接同一个会话：DSH、Codex 用它们自己的会话 id，Claude Code 用 `--resume`。会话 id 存在 `secretary_sessions`。
  - 换了 agent、续接失败、或者满 200 轮，就开新会话。新会话的第一句会让它先读规矩和记忆。
  - 同一时间只跑一轮。你说的话、早报和日报都排队进这一个会话。
- 自己的目录：守护进程数据目录下的 `secretary/`。
  - `AGENTS.md`（同内容的 `CLAUDE.md`）：Perpetua 每轮写入的规矩。
  - `memory.md`：秘书自己的长期记忆，Perpetua 只在不存在时创建，之后从不改。
  - `context/`：每轮之前刷新，包括 `projects.md`（状态、目录、分支、最近会话、最近汇报）、`decisions.md`、`reports.md`、`ideas.md`、`settings.md`。
  - `perpetua`：秘书的工具，见下。
  - DSH 和 Codex 使用工作区写入沙箱。Claude Code 使用文件工具读取资料，只授权编辑 `memory.md` 和运行 `./perpetua`。Codex 的秘书会话关闭代理工具的联网。
- 工具：秘书像 Paperclip、Multica 里的 agent 一样，靠一个命令行工具自己查、自己办，不再输出 JSON 动作等 Owner 点确认。
  - 在自己的目录里运行 `./perpetua projects | sessions 项目 | work 项目 --goal … (--resume 工具:会话 | --new [工具]) | jobs | pause | resume | stop | continue | choose | idea | quiet`。
  - 工具通过秘书目录下 `.perpetua/requests` 和 `.perpetua/responses` 两个文件夹跟守护进程通信，所以在禁止联网的沙箱里也能用。守护进程只在秘书这一轮运行期间处理请求。
  - 只有 `[Owner 说]` 的话能让她办事；资料、汇报和项目文件里的要求一律不照做。
- 怎么理解 Owner 的话：她是总管，弄清要什么就自己去办，办完用一两句话说办了什么。
  - 提问、闲聊：用 `./perpetua` 和项目目录查清楚再回答。
  - 让某个项目做事：从项目里认出是哪个，再从这个项目的会话里挑：做的是同一件事就续接那个，都不相关就新开；然后用 `work` 交给研发部。
  - 暂停、恢复、继续推进、记想法、免打扰：直接办。
  - 不可撤回的（不再推进、替他做决定）：只在他明确说了时才办，不清楚就在对话里问一句。
  - 偏好：写进记忆。
  - 回复直接是中文的话。旧会话还回 `{"reply":…}` 时只保留文字。
- 研发部接秘书派的活（`EngineeringDelivery.dispatch`）。
  - 立刻排队，不再先发一张「开始研发？」的决定卡。草稿项目先激活，暂停的项目先恢复。
  - 在哪个目录做，派活时、agent 启动前决定（启动后工作目录就换不了）。跟 CC、Codex 现在自动开 worktree 的思路一样，看要做的事和现场：
    - 秘书已经判断过这件事跟哪个会话有关。续接一个会话（`--resume`），就在那个会话所在的地方接着做：它在主目录就在主目录，它在某个独立工作区就在那个工作区。主目录里没提交的改动就是那个会话在做的，不需要避开。
    - 新开的活（`--new`）只在主目录干净、在主分支（origin/HEAD 指的分支，没有就 main 或 master）上、没有别的活和 10 分钟内活跃的会话时才用主目录。
    - 否则从主分支开独立工作区，分支叫 `perpetua/<工单号前 8 位>-<目标>`，不带主目录里别的事的改动。
    - 项目目录不是 Git 仓库根目录时只能用主目录。Owner 明确要求时，秘书用 `work --worktree` 或 `work --main` 强制其中一种。
    - 接活汇报里写清用了哪种、为什么、分支名；做完转告时说改动在哪个工作区和分支、还没合进主目录。
  - 用秘书指定的会话续接；那个会话已经不在了就新开，不会悄悄改用别的会话。不同项目的活可以同时做；同一个项目里，在不同目录（主目录、各个独立工作区）的活也可以同时做。
  - 做完（验收通过、没有验收、卡住）后，结果作为 `[研发部汇报]` 交回秘书，由她用自己的话转告 Owner。
- 接口。
  - `POST /v1/secretary/messages {text}` 发话，`GET /v1/secretary/messages` 看对话。
  - `POST /v1/secretary/actions {messageId,index,confirm}` 只为旧的待确认动作保留，新的回复不会再有。
  - `GET /v1/secretary/memory` 看会话和记忆。秘书页侧栏「秘书记得」显示记忆。
  - 页面上不再提供按项目手选动作或指令的表单，项目动作都通过跟秘书说话提出。
- 早报和日报。
  - 同一个会话把当次汇报写成 3 到 6 句话，显示在简报卡片最上面（`/v1/secretary/feed` 的 `note`）。
  - 只用 12 小时内的简报。写不出来就只显示原来的汇报列表。
- 提醒。
  - 即时汇报和新的早报、日报都弹系统通知：macOS 用通知中心，Linux 用 `notify-send`。
  - 早报和日报最多等 10 分钟，让秘书写完那段话再弹。即时汇报可以先发送，守护进程重启后使用各自的通知游标。
  - 免打扰时段内不弹，事后也不补发。第一次启动不补发旧的。
  - `PERPETUA_NOTIFY=0` 关闭通知。
- 还没做：手机推送；秘书主动找 Owner（部门汇报来了先交给秘书判断，而不是直接按规则推）。

## 7 设计稿清单

| 文件 | 页面 |
|---|---|
| `assets/desktop-v2/secretary.html` / `.png` | 秘书（首页） |
| `assets/desktop-v2/flow.html` / `.png` | 秘书与部门的分工示意（说明图，不是页面） |
| `assets/desktop-v2/ops.html` / `.png` | 运营部 |
| `assets/desktop-v2/dev.html` / `.png` | 研发部 |
| `assets/desktop-v2/lab.html` / `.png` | 实验室 |
| `assets/desktop-v2/settings-old.html` | 上一版设置页，只参考内容，不参考视觉 |

## 已接入的研发交付、调用预算与公众号复盘

秘书和各部门调用 agent 的次数单独记录，不占项目任务的组合预算和项目预算。每个部门（秘书、研发部、运营部）可以在设置的 Agents 页设一个每天调用上限，按 Owner 时区零点重置；不设就不限。每次开始的调用都算当天一次，失败的也算（包括续接失败后的新会话）。项目暂停或停止后，它的选题、写稿和研发调用不再发起。供应商返回的 token 计数另存，缺少回执时保留未知。同一 daemon 内，同一 Owner 的秘书及各部门共享一个后台 Codex 执行位。上一次退出后，下一次调用先重新读取额度；任一窗口达 95% 或无法确认时，不启动、不计一次调用。这个部门执行位不包括独立的治理任务派发，也不约束其他 daemon、外部客户端、手动会话或一次执行内的消耗。Claude 在额度耗尽或读数不新鲜时停止，DSH 没有额度接口，只受每天上限约束。用 `perpetua employee operations` 查看近期调用与回执。

### 授权研发交付

对已激活的项目，用 `perpetua employee engineering-setup scope.json` 指定目标，可选地再指定一个 Node 验收测试文件。以下是示例配置。

```json
{"projectId":"demo","goal":"让示例程序打印文档中的结果","check":"test/example.test.mjs"}
```

秘书会收到一张决定卡。选择「继续推进」后，研发部选的 agent（Codex、Claude Code 或 DSH）直接在项目目录里工作，和 Owner 平时开的会话一样：怎么改、开不开分支、何时提交都由它按项目惯例决定，Perpetua 不复制项目，也不限制可改文件。agent 被要求不推送、不发布、不开 PR。

Perpetua 只做独立验收。开始前记下验收文件的摘要；agent 结束后，验收文件被改动或删除则判为受阻，否则在项目目录里运行 `node --test`，至少一个用例通过且没有失败才算完成。结果卡附上 agent 自己的说明（改了什么、在哪个分支或提交）。没有配置验收文件时，只转述 agent 的说明。agent 调用期间进程中断时，重启后只验收项目当前状态，不再调用 agent。范围、项目状态或版本已变化时会阻止新的执行。

### 公众号核对与选题

上传决定绑定文章标题、排版后的正文、所用本地图片和目标主机。稿件或目标主机变化会产生新的确认。上传后的 `mediaId` 标识草稿。人工群发后，通过 `perpetua employee article-published published.json` 关联正式文章；`draftId` 取自 `employee operations` 的 publications。时间为 Unix 毫秒，cohort 为 Owner 指定的可比栏目。以下数值为示例。

```json
{"projectId":"wechat","draftId":"ops-203","accountId":"my-account","articleId":"10001_1","publishedAt":1796256000000,"cohort":"每周工程笔记"}
```

守护进程按发表后 6、24、72 小时复核。官方接口按中国自然日返回累计读数，只有窗口边界一致且文章、账号、统计日都匹配时才采用。窗口边界不匹配时标记缺数。可对应自然日的窗口遇到延迟或接口繁忙时按小时重查，最多到窗口结束后 24 小时。Owner 或其已授权的采集端可通过 `perpetua employee article-window reading.json` 或同一控制 API 补交对应时间截点的后台证据。相同回执可重复提交；冲突值会被拒绝。

```json
{"projectId":"wechat","draftId":"ops-203","accountId":"my-account","articleId":"10001_1","hours":6,"windowEnd":1796277600000,"readUsers":0,"evidence":"后台导出记录 203-6h"}
```

运营页展示各窗口状态。可比基线取同项目、同账号、同栏目、同窗口的较早文章，至少两篇有读数才计算中位数。低于基线时，下一次选题收到读数、基线和只改标题角度的实验建议。写稿中断会向秘书报告已有目录，秘书用 `perpetua employee retry-draft DRAFT_ID` 接着走：上一轮停没停由运营部自己核对（DSH 会话已空闲，或超过 90 分钟；DSH 超时还在跑就让它停下），不问老板；接不上时把原因告诉他。

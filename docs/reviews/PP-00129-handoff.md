# PP-00129 讨论室交接 · 2026-12-13

给接手的 Claude Code、Dot、Codex 和开发者。只靠这个仓库就能继续，无需之前的聊天记录、原机器工作目录或临时测试库。

## 最近更新 · 研讨室第二版

- 设计见 [RFC 第 8 节](../proposals/multi-agent-deliberation.md#8-研讨室第二版--共享发言白板与详细方案) 和 [ADR 012](../adr/012-workshop.md)，用法见 [操作说明](../24-secretary-departments.md#会中引导白板和详细方案)。
- 纯函数在 [workshop.ts](../../src/core/workshop.ts)：白板、主持动作、公开回应、纪要、方案和复核的 schema，提示词，Markdown 导出。状态在 [design-work.ts](../../src/core/design-work.ts)：advance 决定下一步，route 在安全边界处理收尾、用户点名和迟到插话，live 处理插话类动作，plans 从回执还原方案各版。迁移是 [design-work-schema.ts](../../src/core/design-work-schema.ts) 的 workshopMigration。
- 有 floor 的房间才是第二版；旧单轮房间和比较模式走原路径。新工作台发起开放讨论时一律带 rounds。
- 界面在 [app.js](../../web/owner/app.js) 的 workshopRoom、workshopLive、workshopBoard、workshopPlans；回放顺序在 [roundtable.js](../../web/owner/roundtable.js) 的 discussion；样式在 roundtable.css 末尾。
- 验证：`node --test test/workshop.test.mjs`，加上启用 Chrome 后的 design-work 浏览器场景（`--test-name-pattern='workshop floor'`）。只用模拟回执。下一步是用独立库和明确预算做真实多模型实测，重点看回应是否真的引用他人、主持人是否过早收尾、方案长度和耗时。

## 此前更新 · 圆桌与秘书召集

- [操作说明与动画](../24-secretary-departments.md#8-讨论室)。工作台秘书文字入口由 [app.js](../../web/owner/app.js) 的 secretaryInvitePreview 和 secretary-form 提交处理器接入。命中后先拟定席位，确认才调用原有创建接口。不要同时投递普通消息。此路径未覆盖飞书或直接调用消息 API。
- [roundtable.js](../../web/owner/roundtable.js) 负责本地矢量场景、排座、姓名识别和回放；[roundtable.css](../../web/owner/roundtable.css) 负责响应式布局、动作和减少动态效果。新增静态资源在 [owner-dashboard.ts](../../src/core/owner-dashboard.ts) 显式注册。模型文字与用户姓名通过 textContent 渲染。
- 启用 Chrome 后运行下方三份测试，当前 37 项通过。五人流程可以用 --test-name-pattern='secretary invitation' 过滤。仅测试回执，无真实模型调用。历史 36 项记录属于改版前的提交。

## 先恢复到正确位置

- 仓库为 `KylinMountain/perpetua`，GitHub 使用个人账号 `KylinMountain`。从 [实现 PR #129](https://github.com/KylinMountain/perpetua/pull/129) 的最新 head 接手，分支为 `PP-00129-deliberation-phase-a`。本轮功能提交为 `a344a92`，包含远端此前的待办排序修复 `61b7ddc`。基线为 `c4e5c55`。先看远端，后续可能已有新提交。
- [设计 PR #66](https://github.com/KylinMountain/perpetua/pull/66) 是文档分支 `proposal/multi-agent-deliberation`。早期提过的 `feat/pika-secretary-display-name` 只改名字，与讨论室无关。
- 先读仓库根目录的 [AGENTS.md](../../AGENTS.md)。在干净的独立检出里执行以下检查。已有本地修改时保留现场，不覆盖其他人的工作。

```sh
git status -sb
git fetch origin
git log -5 --oneline origin/PP-00129-deliberation-phase-a
git diff --stat origin/main...origin/PP-00129-deliberation-phase-a
git switch PP-00129-deliberation-phase-a
git merge --ff-only origin/PP-00129-deliberation-phase-a
```

尚未合并或安装到日常工作台。项目首页的日常启动方法会使用真实员工数据库。复现下面的测试不用启动它，也不用模型密钥。

## 用户最终要解决的问题

用户可能只有一个模糊念头，也可能刚发布了功能，想讨论使用体验、运营、维护或一篇文章。先帮用户想清楚，允许他继续补充。讨论达到可行动的程度以后，由用户决定是否开单、开哪种单、交给哪个项目。不要根据讨论结论自动实施。

| 决定 | 具体做法 |
| --- | --- |
| 项目可选 | 未关联项目时归当前 Owner，不创建占位项目。转单才要求选接收项目。 |
| 员工、视角和接单岗位分开 | 主持人及讨论者从在岗员工里选，视角按话题建议并可调，执行工具按成员配置解析。不要恢复固定研发工程师、QA、研究员三人组。 |
| 先开放讨论 | 五种开放主题允许 2–5 人。主持人梳理、其余成员分别思考、第一位讨论者回应各方、主持人整理纪要。用户补充一句可继续，新轮使用原始请求、上一轮纪要和新问题。 |
| 需要明确取舍时再比较 | 第六种「比较方案」保留三人、两种备选、独立初审与复核。新会议不能通过旧 authorize 动作直接启动工程。 |
| 转单由人确认 | 已有纪要或比较完成后可按轮次转调研、研发实施、写稿。每种每轮至多一单。不同类型可以分别确认，单号回链。写稿不包含发布授权。 |

[产品与截图](../24-secretary-departments.md#8-讨论室) · [RFC](../proposals/multi-agent-deliberation.md) · [ADR](../adr/011-design-decisions.md) · [接口](../13-interfaces.md#讨论室) · [转单](../29-tickets.md#14-从讨论室转为工单)

## 代码定位

| 要改的行为 | 先读 |
| --- | --- |
| 话题、模型指令、结构化纪要 | [discussion.ts](../../src/core/discussion.ts) 的 subjects、discussionPrompt、afterDiscussionTurn |
| 选人、身份快照、续聊、队列、回执、转单 | [design-work.ts](../../src/core/design-work.ts) 的 roster、invited、current、execute、act、convert、list |
| 两选一比较、盲审、修订、退回 | [design-deliberation.ts](../../src/core/design-deliberation.ts) 的 transition、ownerTimeline。旧的 OwnerDecisionPreview 仅用于演示。 |
| 模型与调用额度 | [design-adapter.ts](../../src/core/design-adapter.ts)、[execution-protocol.ts](../../src/core/execution-protocol.ts)、[resource-budget.ts](../../src/core/resource-budget.ts) |
| 持久化 | [design-work-schema.ts](../../src/core/design-work-schema.ts)、[storage.ts](../../src/core/storage.ts)。修改迁移数组要同步 [历史库帮助脚本](../../test/helpers/historical-storage.mjs)。 |
| 服务端入口 | [entry.ts](../../src/core/entry.ts) 注入适配器和观察器，[control.ts](../../src/core/control.ts) 搜索 /v1/designs。 |
| 三类执行 | 研发 EngineeringDelivery.dispatch，实验室 IdeaExploration.capture 和 start，运营 Operations.startDraftFromLinks。工单由现有 TicketIndex 产生。 |
| UI | [index.html](../../web/owner/index.html)、[app.js](../../web/owner/app.js)、[app.css](../../web/owner/app.css)。从 discussionList、openDesign、paintSeats、openRoom、roundNotes、workCard、ticketFromDiscussion 查起。 |

数据恢复重点：design_work 保存议题、版本和成员，discussion_rounds 保存各轮补充与修订标识，design_turns 保存原始回复和是否接纳，discussion_handoffs 保存确认内容与单号。费用与执行结果另查 department_calls 和 execution_attempts。不要把进程退出当成业务成功，不要手工清除未知尝试。同一工单重试按原始载荷去重。研发在准备目录后再次核验，工单及回链在同一事务提交。

## 可以直接复现的验证

需要 Node 24 与项目 packageManager 指定的 pnpm。安装依赖需要可用的包仓库。安装完成后，下面的讨论专项使用临时 SQLite、真实控制接口和本地测试回执，无需真实模型及日常服务。

```sh
pnpm install --frozen-lockfile --ignore-scripts
export TMPDIR="$(cd "${TMPDIR:-/tmp}" && pwd -P)"
pnpm build
node --test test/design-work.test.mjs test/design-deliberation.test.mjs test/decision-preview.test.mjs
pnpm test
```

自动浏览器验收需本地 Playwright 和 Chrome。下例将开发依赖放在临时目录，避免改变项目锁文件。其他系统把浏览器路径换成本机实际安装位置。

```sh
pw_dir="$(mktemp -d)"
npm install --prefix "$pw_dir" --ignore-scripts --no-save playwright
export PERPETUA_PLAYWRIGHT_MODULE="$pw_dir/node_modules/playwright/index.mjs"
export PERPETUA_BROWSER_EXECUTABLE="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
export PERPETUA_SCREENSHOT_DIR="$(mktemp -d)"
node --test test/design-work.test.mjs test/design-deliberation.test.mjs test/decision-preview.test.mjs
```

`scripts/decision-preview.mjs` 是早期试验，只有单一比较案例和模拟按钮。验收新讨论室必须运行 [design-work.test.mjs](../../test/design-work.test.mjs) 内的两个浏览器场景。真实工作台路由为 `#/discussions` 和 `#/discussions/<room>`。

## 证据和接下来要做的事

1. `a344a92` 在 macOS 本地默认套件 1105 通过、35 跳过。另开 Chrome 的讨论专项 36 项全过。验证了 2–5 人、项目可选、跨重启追问、版本变化、部门拒单回滚、已撤销讨论与研发工单竞争、重复转单和三种业务记录。测试未启动真实研发、调研、写稿或发布。旧三方测试库的副本已能升级并显示历史记录。
2. 早期真实验证使用的是二选一流程。Codex 指定 gpt-6-luna，Claude Code 实际回执为 claude-sonnet-5-5，DSH 读取 deepseek-flash 配置。临时适配器仅用于当时的隔离试验，正式分支没有固定这些型号。Sonnet 初次回答超长被拒，限制长度后通过初审。DSH 退回第 2 版，Sonnet 退回第 3 版，达到 10 次尝试后暂停。该轮没有通过最终复核，没有派工。勿将其写成新版开放讨论的真实验收。
3. 下一项优先验证新版开放讨论的真实多模型输出长度、跨轮保真度和耗时。使用另行授权的测试材料、独立数据库和明确调用预算。不要复用以往试验授权访问日常库、模型、生产数据或外部通知。正式 Claude 路径需要配置文本适配器，单纯 CLI 登录不等于 daemon 可用。具体配置见代码，勿提交密钥和本机配置。
4. 已知缺口：比较模式两席同意时可能绕过产品取舍确认。见 [验收记录](../17-acceptance.md#讨论室验收)。当前显式转单仍要求人确认。需要进一步区分团队可决定、需要 Owner 取舍和仅需澄清权限三种情况。不要把一致推荐视为授权。
5. 原有可选 `test/owner-dashboard.test.mjs` 曾在 main 与旧实现分别复现两处过期断言（设置页旧提示、员工页“待接单”）。独立于上述 36 项。新提交的 GitHub 检查、合并和实际启用状态一律以最新 PR 为准。

## 建议给接手者的第一句话

请从 KylinMountain/perpetua 的 PR #129 最新提交继续，先读本交接和 AGENTS.md，核对远端与本地差异。在临时库重跑讨论室专项，先汇报已验证范围和下一处真实问题，保留用户明确选人、项目可选、先讨论后确认转单的产品边界。

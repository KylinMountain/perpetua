# Owner page review — 2026-12-05

Walked every page of the Owner workbench as the Owner, on a read-only copy of the real database.
For each page: why the Owner comes here, what they see first, what they click next, and whether names are in their words.

## 秘书

The Owner comes here to talk and to see what waits on them.

| # | Problem | Fix |
|---|---------|-----|
| S1 | Bug: the second and later reports in a brief render as "`work-834ab792-…` 的选题 · 来自 1 条收录". `reports.map(reportCard)` passes the array index as the `compact` flag. | Call `reportCard(report)` explicitly. |
| S2 | A topic round appears three times in a row: the report card prints the whole summary (12 candidates, 4 left-out readings), the secretary repeats it in her words, and "待你决定" prints the summary again. | A topic report is one line: day, candidate count, recommended count, chosen topic, state, and a 看选题 link. The full list lives on the 选题 page. |
| S3 | "依据 16 项 · 详见后台记录" points at records with no button to reach them. | Drop the line from report cards; the 选题 page and each project carry their records. |
| S4 | "这次秘书没有整理成话，原始汇报见上方。" reads like an error message. | "秘书没有另外总结，汇报在上面。" |

## 研发部

The Owner comes here to see which projects move, which wait on them, and why.

| # | Problem | Fix |
|---|---------|-----|
| D1 | A blocked project says "已停止，需处理阻塞" but not why. The reason (no access to the working directory) only appears in the right rail. | Put the job's reason on the project card. |
| D2 | "打开" does not say what opens. It shows a command to resume the coding session. | Rename to "续接会话". |
| D3 | "续接会话 session-827234aa-3a13-…" shows a raw session id. | Show the tool and time only. |
| D4 | Team rows read "研发工程师 · 研发工程师 · 在岗" when the name is the role. | Show the role only when it differs from the name. |
| D5 | The same blocked job appears three times: project card, 执行与验收, 员工工单. | Each project title opens its own page (`#/project/<id>`): the current job with its steps (交代 → 执行 → 验收测试 → 等你验收 → 完成), why it is stuck, every attempt, QA evidence and the job's actions; earlier jobs, brief, sessions to continue, and a box to tell the secretary. The list keeps one line per project; 执行与验收 and 员工工单 are gone. |

## 运营部

The Owner comes here to see what the content team is doing and what waits on them.

| # | Problem | Fix |
|---|---------|-----|
| O1 | 选题库 cards show "渠道运营 · 渠道运营 · 实际工具 DSH" but not what matters: how many candidates and which was chosen. | Card shows candidate and recommended counts and the chosen topic; the whole card opens the 选题 page. |
| O2 | "在做与待验证" repeats the 稿件 shelf below it, in a cramped column with 看稿 / 后台记录 / 检查后重试 stacked. | Each row's title opens the article; keep only 检查后重试 for blocked rows. Records stay on the article page. |
| O3 | "公众号 · 后台记录" sits right under the page title, as if it were the main action. | Move it to the bottom of the page. |

## 实验室

| # | Problem | Fix |
|---|---------|-----|
| L1 | "打开记录与操作" is vague. | "打开". |
| L2 | Two explanatory sentences above the board. | Remove; the placeholder says what the box does. |
| L3 | Five board columns, mostly empty ("暂无调研。", "暂无验证。"…), so one idea sits in a wide field of empty boxes. | One list grouped by what the Owner does next: 等你决定, 在做, 想法; 暂存与归档 folds away. Each row shows the full idea, its stage, who leads, a five-step bar, and why it waits. |
| L4 | Opening an idea put its record under the board, with eight forms (授权有限探索, 补充新证据, 暂存或放弃…) as the main way to act. | Each idea has its own page: stage bar, explorations, reports and evidence, and a box to tell the secretary, with suggestions that fit the stage (调研一下 / 转成项目 / 先放着). The forms fold under 自己填表. |
| L5 | "还没有授权的实验室项目" with no way forward. | Add a 去设置 link. |

## 员工

| # | Problem | Fix |
|---|---------|-----|
| E1 | Every employee shows "0 项研发在办", including the content team, who never take engineering jobs. | Show open work only when there is some, and call it 工单. |
| E2 | The page offers an "授权并派单" form. The agreed model is that the Owner gives work through the secretary. | Removed. The Owner tells the secretary who does what; the secretary can name an employee, a check and a writing handoff. |

## 设置 · 项目

| # | Problem | Fix |
|---|---------|-----|
| P1 | 28 projects, each with its own 后台记录 button: a wall of identical buttons. | Remove them from the settings list; records are reached from the project in 研发部. |

## 设置 · 其他分页

| # | Problem | Fix |
|---|---------|-----|
| T1 | 团队: every member row carries 编辑档案 and 停用新收单, a wall of buttons for a rare action. | Rows keep only 编辑档案; 停用新收单 / 恢复收单 / 完成离职 move into the member's profile. |
| T2 | 团队: "已打开档案版本 3" shows a raw version number. | Say something only when the profile changed under the Owner. |
| T3 | 项目: code project names lead nowhere. | Each name opens the project page. |
| T4 | 项目 / 内容运营: empty states say "跟秘书说一声就能建", but the secretary cannot create projects. | Drop the claim. |
| T5 | 汇报: "尚未设置汇报节奏。" above a form that already holds the current values; "每次决定上限" is unclear. | Drop the line; rename to "每次最多几件待决定". |
| T6 | 团队, 项目, 内容运营, Agents: paragraphs of explanation above the controls. | Cut to a few words or remove. |
| T7 | 实验室: choosing the research folder creates a draft 实验室 project with no department or responsibility, so the lab page keeps saying "还没有授权的实验室项目", and the secretary has no command to authorize one. | Owner's call: choosing the folder is the authorization. The project is activated and handed to the 实验室; each idea's research still starts only on the Owner's word. |

## 看稿 / 选题

Already reworked on 2026-12-04/05 (own pages, pictures, layout preview, day strip, date picker, article progress). No new problems found.

## Done in this pass

S1–S4, D1–D5, O1–O3, L1–L5, E1–E2, P1, T1–T7.

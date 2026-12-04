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
| D5 | The same blocked job appears three times: project card, 执行与验收, 员工工单. | Later: a project detail page that holds the job, its attempts and QA; the list keeps one line per project. |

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

## 员工

| # | Problem | Fix |
|---|---------|-----|
| E1 | Every employee shows "0 项研发在办", including the content team, who never take engineering jobs. | Show open work only when there is some, and call it 工单. |
| E2 | The page offers an "授权并派单" form. The agreed model is that the Owner gives work through the secretary. | Later: decide with the Owner whether this form stays. |

## 设置 · 项目

| # | Problem | Fix |
|---|---------|-----|
| P1 | 28 projects, each with its own 后台记录 button: a wall of identical buttons. | Remove them from the settings list; records are reached from the project in 研发部. |

## 看稿 / 选题

Already reworked on 2026-12-04/05 (own pages, pictures, layout preview, day strip, date picker, article progress). No new problems found.

## Done in this pass

S1–S4, D1–D4, O1–O3, L1–L2, E1, P1.

## Left for later

- D5: project detail page for 研发部.
- E2: the direct dispatch form on employee pages.

# UI / UX walkthrough — 2026-12-04

Build: `main` @ `2ad49e2`, served from source against a snapshot of the real `~/.perpetua/employee.sqlite`, viewed at 1440×900 in a browser (same web UI the Tauri shell loads). Pages covered: 连接, 秘书, 研发部, 运营部, 实验室 + idea detail, 设置 · 项目.

Severity: **P0** breaks trust or blocks a task · **P1** clearly hurts daily use · **P2** polish.

## P0

1. **Agent's internal reasoning shown as a secretary message.** In 秘书, after the 12-04 早报 event, a bubble reads in English: "Now the time is 2026-12-04T13:42 (Friday). The event says 早报 … Let me check context/decisions.md fresh …". The owner sees the prompt-following scratchpad, not a brief. The reply path needs to drop anything that isn't the final answer (and the 早报 itself never arrived).
2. **Folder switch for 公众号 is blocked forever once any review ends `unknown`.** `WorkspaceRegistry.pendingProject` (`src/core/workspace-registry.ts`) counts `content_reviews.state='unknown'` as in-flight, but `unknown` is terminal: every writer sets `finished_at` with it (`src/core/operations.ts` restart recovery, version change, cancel). The comment right above the `department_calls` query already notes the same trap. Live case: `review-9d67a26d…` (invalid_review_evidence, finished) keeps 设置 → 内容运营 → 搬过去并换用 failing with "项目仍有在途或待核对的执行，确认停止后才能切换目录", and the page offers no way to "确认停止".
3. **Raw system strings reach the owner.** `DSH Desktop turn did not finish; its outcome needs checking`, `session_result_unknown`, `draft_material_depth_limit`, `review_interrupted`, a full `dsh --profile headless --patch /var/folders/… getcwd: Operation not permitted` command line in 研发部, evidence shown as UUIDs/hashes (`a4ebe371-…`, `secretary-b450b11…`). Each needs a one-line owner reason plus "what I'll do / what you decide"; raw detail belongs behind 材料与会话.

## P1 — secretary

4. **Conversation opens at the oldest message** (scrollTop 0 of a ~6,700px page). A chat surface should land on the latest turn and the composer.
5. **Status rail contradicts the stream.** 进行中 says "暂无进行中的任务" while AlphaAgents is blocked and a 公众号 review is running; 早报 says "08:30 · 已汇报" but the brief card is stamped 13:42; 秘书记得 is "（还没有记下什么。）" after days of decisions the secretary clearly knows.
6. **通知投递 is delivery-log noise.** Four entries, two of them identical ("运营部有急事" ×2), each with "通道接受回执不代表你已读到。" That disclaimer is for us, not the owner. Collapse to "已推送 N 条" or drop.
7. **Same backlog repeated.** The 11-25 / 12-02 topic batches are re-listed in four consecutive secretary replies. Once a decision card exists, replies should point at it, not re-enumerate.
8. **Decision cards vs. chat answers drift.** The 12-03 card shows "已决定"; the 12-02 card shows "决定已过期，已搁置" while the secretary still says "也还在等你决定". One source of truth per decision.
9. **"秘书这次没有回应，可能是 agent 出错或超时。再说一次试试。"** appears twice; it shifts recovery to the owner. Secretary should retry/recover itself and only surface it if that fails.

## P1 — departments

10. **研发部 repeats a ~400-character work order three times** (project card, 执行与验收, 员工工单 rail). Show a one-line title; full text on demand.
11. **研发部's only action is "去秘书处处理"** — fine with the conversation-first model, but then the blocked card should say what the secretary needs from you (the A/B direction question it actually asked).
12. **运营部 "看稿" opens a 5,000-character article inside a 177px kanban column** (≈9,300px tall). Reading a draft needs a reader view (side panel or full page, ~680px measure).
13. **Counts disagree.** 运营部 says 2026-12-03 选题 "来自 16 条收录"; the secretary says the batch read 32. Label which number is which (evidence used vs. collected).
14. **"渠道运营 · 渠道运营 · 实际工具 DSH" / "未记录 · 实际工具 未记录"** — duplicated role names and empty metadata. Hide fields with no value.
15. **Sidebar badges mean different things.** 研发部 1 = needs you; 实验室 1 = one idea merely 已记录. Badges should only count things waiting on the owner.

## P1 — 实验室

16. **The idea detail is a stack of forms** (补充新证据 textarea, 目标项目 select, 暂存/放弃 radio with 原因/何时复查/恢复条件, plus 记个想法 input on the board). This contradicts the conversation-first rule (secretary acts from plain words, no forms/confirm buttons). Keep the board read-only; route every action through 秘书.
17. "已打开版本 1 · 操作绑定此版本" is an implementation concept; the owner doesn't think in versions here.

## P1 — 设置

Ten tabs, and most of what's on them is either duplicated elsewhere, empty, or an internal control the owner never needs. Per tab:

- **项目** — 28 rows of name + path + "材料与会话"; no active/quiet state. Two old AlphaAgents copies show "还没加入 · 加入项目" as if they were candidates.
- **内容运营** — the 换文件夹 flow is a five-field form (放在哪 select, 文件夹, 现有资料 select, a preview line, a second "将从…切换到…" line) for one decision. On failure it only shows a toast with no way forward (see P0 #2). The upload-host picker offers `tradingagents-box`, a box unrelated to 公众号.
- **实验室** — one row "研究资料文件夹 · 未设置 · 选择…". Fine, but could live in 内容运营/项目 as "folders".
- **团队** — the worst. Seven member cards, each "X · 在岗 · 默认工具 部门设置" (role repeated as name), then a **默认收单** block that repeats a "停止默认收单 / member / 保存" form **11 times** (per team, then again per member, including 秘书), then a full 新建成员 form. The page is ~2,400px of controls for something the owner sets once.
- **汇报** — says "尚未设置汇报节奏" with every field blank, while the secretary rail shows 早报 08:30 / 日报 21:00 already running. Settings and behaviour disagree.
- **Agents** — the useful tab (which agent per step). But the 每天调用上限 list has a row with no label ("今天已调用 0 次", the lab), and "正在读取额度…" never resolves.
- **Skills** — a read-only list of five skills scanned from `~/.agents/skills`, with truncated English descriptions. No action is possible, so it's inventory, not a setting.
- **基础设施** — clear and useful (hosts, online state, re-check). Keep.
- **渠道账号** — "公众号只读接入" asks for an Access Token that is lost on restart, and its project picker lists AlphaAgents, which has nothing to do with 公众号.
- **连接与授权** — "暂无统一授权设置。项目动作在秘书页确认。" plus a 断开 button. A tab whose content is "nothing here".

Suggested shape: 4 tabs. **工作区** (project folders, content/lab folders, with active/quiet shown), **Agents** (per-step agent + daily caps), **机器与账号** (hosts + 公众号 upload/read access together), **汇报** (prefilled with what actually runs). Team defaults collapse to one line per team with the member named; member editing goes through the secretary. Skills and 连接与授权 move to an "关于本机" footer or disappear.

## P2

18. Login page: one field, no hint where the token comes from (desktop app handles it, but the web path doesn't say `~/.perpetua/control-token`).
19. 设置 · 项目 lists 26 joined projects with only "材料与会话" each; nothing shows which are active vs. quiet, which is the only thing the owner would come here to check.
20. Visual system is calm and consistent (warm grey, one green accent, small type). Body text at ~13px with long CJK paragraphs is dense; 14–15px and a narrower measure in the chat column would read better.

## Against the vision

The vision is "an always-on secretary that keeps track of the work and brings decisions back to you". What works: the secretary's best replies (the AlphaAgents A/B summary, the Uber freeze-limit diagnosis with A/B/C options) are exactly that — short, evidence-backed, one decision. What undercuts it:

- **The owner is still the error handler.** Most of the stream today is failures (stuck review, getcwd, unknown sessions) handed up raw. An always-on secretary should absorb and retry routine failures and only escalate decisions.
- **Three surfaces, three stories.** Chat, department boards and the rail each report state differently and sometimes contradict. The secretary's own summary should be the canonical state; boards should render it, not compute their own.
- **Briefs aren't landing.** 早报 is the core ritual; today it leaked reasoning and arrived 5 hours late. Reliability of the brief matters more than any new department surface.
- **Memory looks empty.** "秘书记得" being blank undermines "persistent agent with its own memory" even if context files exist; show what it actually carries.

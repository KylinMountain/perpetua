# ADR 003 工单：数据权威、会话作用域与自动收尾

状态：已采纳，2026-12-06 首版按本文实现。产品行为见 [29 工单](../29-tickets.md)；本文只定实现约束。基线为 docs/tickets-design 分支当时的代码。

## 背景

秘书今天的“工单”是 `engineering_delivery` 的一行（`work` 新建、`revise-work` 在原会话和原工作区续做下一轮、`close-work` 收尾），状态已接近 Multica 七态，轮次记在 `engineering_delivery_attempts`。会话登记 `workspace_sessions.task_ref` 绑定这一行，所以第二行想续接同一原生会话时被 `native_session_scope_conflict` 拒绝（`src/core/workspace-registry.ts` 的 `sameScope`）。`revise` 只接受 `in_review` / `blocked`，在跑时不能追加，Done 之后不能重开。

## 决定 1：工单没有自己的状态，状态在各部门已有记录里

- 新增 `tickets` 作为**编号索引**：`(owner_id, key)` 主键，记 `project_id`、`seq`、`department`、`title`、`record_kind`、`record_id`、`generation`、`keep_open_generation`、创建来源消息。`UNIQUE(owner_id, record_kind, record_id)`。**不设 state 列。**
- 研发工单的权威记录是 `engineering_delivery`，一张单对应一行（加 `ticket_key` 列）。这一行持有会话、worktree、分支和轮次；重开是同一行回到 `queued` 并进入下一轮，不新建行。
- 运营、实验室的权威记录仍是稿件流程（`operations_drafts`、`operations_draft_jobs`、`draft_approvals`、`article_links`）和探索流程（`idea_explorations`）。工单列表通过映射读出七态，不回写这些流程。
- `work_requests` 不作为工单。它是一次性的角色委托合约：截止时间必填、`acceptance_digest` 唯一、`task_id UNIQUE`，承载不了可重开、多要求、多轮的长期工单。团队委托仍可用它，经 `engineering_delivery.parent_request_id` 关联到工单。

研发状态映射：

| `engineering_delivery.state` | 七态 |
| --- | --- |
| `backlog` | Backlog |
| `offered`、`queued`、`awaiting_worker`、`awaiting_resource` | Todo |
| `running`、`interrupted` | In Progress |
| `in_review` | In Review |
| `blocked` | Blocked |
| `done` | Done |
| `cancelled` | Cancelled |

运营映射（`draftIssueStatus`）：写稿或审稿进行中 → In Progress；稿件写好等老板看、或已进草稿箱等他群发 → In Review；`article_links` 有公开发布记录 → Done；失败或缺材料 → Blocked。实验室：一次研究（`idea_explorations` 一行）一张单，想法页上的状态沿用想法自己的映射（`ideaIssueStatus`）。

运营稿件和实验室研究的单号由守护进程补：`TicketIndex.indexDepartmentRecords()` 每个循环给还没单号的 `operations_drafts` / `idea_explorations` 按开始时间开单（`record_kind` 为 `draft` / `exploration`）。它们的单号链接跳到原来的稿子页、想法页。

## 决定 2：单号

- `project_ticket_prefixes(owner_id, project_id, prefix, next_seq)`，`UNIQUE(owner_id, prefix)`。首版前缀写入后不改。
- 开单在同一事务里 `next_seq + 1` 并插入 `tickets`，单号 `prefix-%05d`，超过五位自然变长。

## 决定 3：要求队列

首版实现（2026-12-06）没有新建 `ticket_requests` 表，要求挂在研发记录上：

- `engineering_delivery.pending_notes`：JSON 数组，按到达顺序存老板还没被某一轮带上的话，最多 20 条；与上一条相同的话不重复追加（同一消息重复投递、命令重试）。
- 一轮启动时，把当时的 `pending_notes` 写入提示（“老板后来又说：”），并记在这一轮的 `engineering_delivery_attempts.owner_notes` 上。
- 在跑时追加：只追加 `pending_notes`，状态不变。一轮交回 In Review 后，若还有这一轮没带上的话，直接按 `revise` 的路径排下一轮（同一会话、同一 worktree，`from='running'`），不停在 In Review。交回 Blocked 时，这一轮已经带上的话清掉（不再当新要求重发），没带上的留着，随他下一次 `add` 一起带上。
- `done`（老板收尾）清空 `pending_notes`，且不限当前状态：Backlog、Todo、In Progress、In Review、Blocked 都能直接收尾，正在跑的一轮会停掉。收尾前的状态、PR 和追加要求只作提示，不作拒绝条件。时间线记 `actor='owner'`；带了老板原话时一并写入 reason。
- `cancelled` / `backlog` 的单不接受追加。

首版没做：员工交回时留下的“下一步”不写成要求（员工自己判断做完写 `状态：in_review`，缺东西写 `blocked`）；挂错纠正（把要求从一张单挪到另一张）没有命令。需要时再补表。

## 决定 4：会话作用域与运行锁

- `workspace_sessions.task_ref` 改为 `ticket:<key>`。同一员工、同一工单的后续轮次续接同一会话，`sameScope` 不再冲突。
- 运行锁沿用 `workspace_session_uses` 的 `prepared` / `launching` / `unknown`，不另建。同一张单同一时间只跑一轮（`engineering_delivery` 单行加现有 controller 保证），因此一张单的 worktree 天然只有一个写入者。
- 后继会话（换工具、会话坏、上下文过长、老板要求）在同一 `task_ref` 下新建，记录前驱；前一轮退出核实后才在原 worktree 启动。

## 决定 5：交付代次与重开

- `tickets.generation` 从 1 开始。对 `done` 的单追加要求，在一个事务里：`generation + 1`、`engineering_delivery` 回到 `queued` 并进入下一轮（`closed_by` 清空）。`cancelled` 的单不重开，老板要做就开新单。
- PR 首次关联时记下当时的 `generation`。只有当前代次的 PR 参与自动收尾；旧代次 PR 的迟到或重复合并通知只更新观察记录。
- 重开时记 `tickets.generation_started_at`。重开后才第一次看到、但在那之前就已合并或关闭的 PR（`mergedAt` / `closedAt` 早于它）记到上一代次，不算这一轮的交付。
- `keep_open_generation = generation` 表示老板说过“先别收尾”；重开后自然失效。

## 决定 6：PR 关联与观察

- `ticket_pull_requests(owner_id, repo, number, ticket_key, generation, head_branch, title, url, link_source, observed_state, merged_at, observed_at, excluded_at)`，主键 `(owner_id, repo, number)`：一个 PR 至多属于一张单。`observed_state` 只有 `open` / `merged` / `closed`。
- 只认项目自己的仓库：在项目目录里跑 `gh pr list --state all --limit 100` 找新 PR；已关联、仍是 open、又不在这 100 个里的 PR 逐个 `gh pr view` 刷新，老 PR 合并也看得到。`repo` 取自 PR 链接；单号必须属于这个项目。分支名以单号开头或标题以单号开头（允许 `[PP-00012]`）才关联（`link_source` 记 `branch` / `title`）。正文提到不关联。
- 守护进程每 5 分钟，以及有研发单刚交回 In Review 时，对“仍归研发部、有没收尾研发单或仍有 open PR”的项目各查一次（`src/core/ticket-pull-requests.ts`，`gh` 可注入，便于测试）。用的是本机 `gh` 当前登录的账号，首版没有按项目切换账号。查询失败保持原观察，不写 `closed`；某个项目观察出错只跳过它，不影响守护进程。
- `excluded_at` 非空的 PR 不再被自动挂回；老板用 `unlink-pr 单号 PR号` 摘除；同一张单上两个仓库有同号 PR 时要加 `--repo owner/name`。被替换或摘除的 PR 保留记录。
- 当前代次的 PR 关闭未合并（包括两次观察之间开了又关、第一次看到就已关闭的），本代次又没有别的 open / merged PR：写一条 `urgency='now'`、`kind='blocked'` 的部门汇报，秘书问老板放弃还是接着改。

## 决定 7：自动收尾是一次条件更新

在每次 PR 观察后重新判定（这个项目所有 In Review 的单），以及 `unlink-pr` 之后。判定在部门事务内用一条条件 UPDATE 完成，SQLite 单写事务保证与追加要求串行：

```sql
UPDATE engineering_delivery SET state='done', finished_at=:now, relayed_at=NULL, closed_by='pull_request'
WHERE owner_id=:owner AND ticket_key=:key AND state='in_review'
  AND pending_notes IS NULL AND cancel_requested_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM tickets t WHERE t.owner_id=:owner AND t.key=:key AND t.keep_open_generation=t.generation)
  AND EXISTS     (SELECT 1 FROM ticket_pull_requests p JOIN tickets t ON t.owner_id=p.owner_id AND t.key=p.ticket_key
                  WHERE p.owner_id=:owner AND p.ticket_key=:key AND p.generation=t.generation
                    AND p.excluded_at IS NULL AND p.observed_state='merged')
  AND NOT EXISTS (SELECT 1 FROM ticket_pull_requests p JOIN tickets t ON t.owner_id=p.owner_id AND t.key=p.ticket_key
                  WHERE p.owner_id=:owner AND p.ticket_key=:key AND p.generation=t.generation
                    AND p.excluded_at IS NULL AND p.observed_state='open');
```

判定时机：每次 PR 观察之后、`unlink-pr` 之后。一轮交回时不当场判定，而是让守护进程提前查一次 PR：这一轮刚开的 PR 先被看到，才不会拿上一轮已合并的 PR 把单子收掉。这一轮还在跑（有 controller）时不判定；项目已移交别的部门时不判定、也不问关闭的 PR。更新成功才写一次收尾汇报（沿用 `reportFromDepartment` 的 `factKey` 幂等）；`closed_by='pull_request'` 加 `relayed_at=NULL` 让秘书的 `relayNext` 转告一句“PR 已合并，自动收尾”，只转一次。追加要求先提交，条件不成立，单子继续；收尾先提交，后到的追加按决定 5 重开。外部 `gh` 调用在事务外完成，先写观察再判定。

## 决定 8：当前工单

- `ticket_focus(owner_id, project_id, ticket_key, updated_at)`：老板的工作要求挂到某张单（`open` / `add`）时更新。查询、部门汇报和自动收尾不改它。
- 秘书每轮的上下文带上各项目的当前工单、状态和最近一句要求。

## 决定 9：迁移

- 已有 `engineering_delivery` 每行生成一张单，按创建顺序分配单号；`done` / `cancelled` 只补单号。`UNIQUE(record_kind, record_id)` 保证重复运行不重复开单。
- `workspace_sessions.task_ref`、`workspace_artifacts.task_ref` 从 `engineering:<行标识>` 改为 `ticket:<key>`，与开单在同一个部门事务里完成；占用记录挂在会话上，不随 `task_ref` 变化，所以在跑的一轮不丢锁。
- 不自动合并行，相同原生 session ID 也不合并。老板说两张是一件事时，把一张以“并入 PP-xxxxx”取消，在另一张上续办。
- `work` / `revise-work` / `close-work` 保留为新命令的别名，直到秘书提示词切换完成。

## 被否决的方案

| 方案 | 否决原因 |
| --- | --- |
| 以 `work_requests` 作为工单 | 一次性合约约束（见决定 1），改造代价大于新增索引 |
| 新 `tickets` 表持有自己的七态 | 与 `engineering_delivery.state` 形成两套可写状态 |
| 根据员工自述的“剩余工作”判断能否收尾 | 无法验证；改为持久化的待跑要求（决定 3） |
| 每句话或每个 PR 一张单 | 正是这次事故的原因 |
| 秘书或部门自主开单 | 老板 2026-12-06 决定开单要他说 |

## 必测约束

1. 同一消息重复投递只产生一条要求。
2. 在跑时追加：这一轮结束直接续跑，不进 In Review，同一会话、无作用域冲突。
3. 重开后旧代次 PR 的合并通知不收尾。
4. PR 合并时一轮仍在跑：不收尾；这一轮交回后，下一次 PR 观察里没有 open PR、无待跑要求才收尾。
5. `keep-open` 生效时不自动收尾；重开后失效。
6. 未登记仓库里的同名单号 PR 不关联；被摘除的 PR 不重新挂回。
7. 追加与收尾两种提交顺序都不丢要求、不重复汇报。
8. 一轮进行中重启：要求不丢，不重复启动（沿用现有核对）。
9. 迁移运行两次单号不变；同一原生 session ID 的不同行不被合并。
10. 换工具接手：后继会话在原 worktree 启动前，前一轮退出已核实。

对应测试：1、2、7 在 `test/engineering-delivery.test.mjs`（“words added while an attempt runs…”“closing settles words…”）；3–6 在同文件的 PR 与自动收尾用例（“PRs of another project or of the work before a reopen…”“a PR first seen after a reopen…”“a PR merged while an attempt runs…”等）和 `test/secretary-agent.test.mjs` 的自动收尾转告；8、10 沿用原有的重启与换工具用例；9 是“work recorded before tickets gets keys…”。

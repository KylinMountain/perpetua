# ADR 003 工单：数据权威、会话作用域与自动收尾

状态：提案，2026-12-06。产品行为见 [29 工单](../29-tickets.md)；本文只定实现约束。基线为 docs/tickets-design 分支当时的代码。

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

运营映射：写稿或审稿进行中 → In Progress；稿件写好等老板看、或只上传草稿 → In Review；`article_links` 有公开发布记录 → Done；失败或缺材料 → Blocked。实验室映射在实现时按 `idea_explorations` 的实际状态补全，并配测试。

## 决定 2：单号

- `project_ticket_prefixes(owner_id, project_id, prefix, next_seq)`，`UNIQUE(owner_id, prefix)`。首版前缀写入后不改。
- 开单在同一事务里 `next_seq + 1` 并插入 `tickets`，单号 `prefix-%05d`，超过五位自然变长。

## 决定 3：要求队列

- `ticket_requests(owner_id, ticket_key, request_id, message_id, ordinal, text, generation, created_at, consumed_attempt, disposition)`，`UNIQUE(owner_id, message_id, ordinal)`，重复消息和命令重试不重复追加。
- 一轮启动时，把当时本代次所有未消费的要求写入提示并标记 `consumed_attempt`。
- 在跑时追加：只插入要求，状态不变。一轮结束时，若本代次还有未消费的要求，直接按 `revise` 的路径排下一轮（同一会话、同一 worktree），不进 `in_review`。
- 员工交回时留下的下一步，也作为一条要求写入（`message_id` 用交回回执标识），所以“还有后续”是可查询的持久事实，而不是靠解析回复文字。
- 挂错纠正：未消费的要求改 `ticket_key` 并记录 `disposition`；已消费的不动。

## 决定 4：会话作用域与运行锁

- `workspace_sessions.task_ref` 改为 `ticket:<key>`。同一员工、同一工单的后续轮次续接同一会话，`sameScope` 不再冲突。
- 运行锁沿用 `workspace_session_uses` 的 `prepared` / `launching` / `unknown`，不另建。同一张单同一时间只跑一轮（`engineering_delivery` 单行加现有 controller 保证），因此一张单的 worktree 天然只有一个写入者。
- 后继会话（换工具、会话坏、上下文过长、老板要求）在同一 `task_ref` 下新建，记录前驱；前一轮退出核实后才在原 worktree 启动。

## 决定 5：交付代次与重开

- `tickets.generation` 从 1 开始。对 `done` / `cancelled` 的单追加要求，在一个事务里：`generation + 1`、插入要求、`engineering_delivery` 回到 `queued` 并进入下一轮。
- PR 首次关联时记下当时的 `generation`。只有当前代次的 PR 参与自动收尾；旧代次 PR 的迟到或重复合并通知只更新观察记录。
- `keep_open_generation = generation` 表示老板说过“先别收尾”；重开后自然失效。

## 决定 6：PR 关联与观察

- `ticket_pull_requests(owner_id, repo, number, ticket_key, generation, head_branch, link_source, observed_state, merged_at, observed_at, excluded_at)`，主键 `(owner_id, repo, number)`：一个 PR 至多属于一张单。
- 只在项目登记的仓库里查找；分支名以单号开头或标题以单号开头才关联（`link_source` 记 `branch` / `title`）。正文提到不关联。
- 本机 `gh` 每 5 分钟查询未收尾工单和仍有 open PR 的工单，按项目规则选择 GitHub 账号。查询失败保持原观察，不写 `closed`。
- `excluded_at` 非空的 PR 不再被自动挂回；被替换或摘除的 PR 保留记录。

## 决定 7：自动收尾是一次条件更新

在以下时机重新判定：PR 观察变化、一轮结束、`keep-open` 变化。判定在部门事务内用一条条件 UPDATE 完成，SQLite 单写事务保证与追加要求串行：

```sql
UPDATE engineering_delivery SET state='done', finished_at=:now
WHERE owner_id=:owner AND ticket_key=:key AND state='in_review'
  AND NOT EXISTS (SELECT 1 FROM ticket_requests r JOIN tickets t ON t.owner_id=r.owner_id AND t.key=r.ticket_key
                  WHERE r.owner_id=:owner AND r.ticket_key=:key AND r.generation=t.generation
                    AND r.consumed_attempt IS NULL AND r.disposition IS NULL)
  AND NOT EXISTS (SELECT 1 FROM tickets t WHERE t.owner_id=:owner AND t.key=:key AND t.keep_open_generation=t.generation)
  AND EXISTS     (SELECT 1 FROM ticket_pull_requests p JOIN tickets t ON t.owner_id=p.owner_id AND t.key=p.ticket_key
                  WHERE p.owner_id=:owner AND p.ticket_key=:key AND p.generation=t.generation
                    AND p.excluded_at IS NULL AND p.observed_state='merged')
  AND NOT EXISTS (SELECT 1 FROM ticket_pull_requests p JOIN tickets t ON t.owner_id=p.owner_id AND t.key=p.ticket_key
                  WHERE p.owner_id=:owner AND p.ticket_key=:key AND p.generation=t.generation
                    AND p.excluded_at IS NULL AND p.observed_state IN ('open','unknown'));
```

更新成功才写一次收尾汇报（沿用 `reportFromDepartment` 的 `factKey` 幂等）。追加要求先提交，条件不成立，单子继续；收尾先提交，后到的追加按决定 5 重开。外部 `gh` 调用在事务外完成，先写观察再判定。

## 决定 8：当前工单

- `ticket_focus(owner_id, project_id, ticket_key, message_id, updated_at)`：老板的工作要求挂到某张单（`open` / `add`）时更新。查询、部门汇报和自动收尾不改它。
- 秘书每轮的上下文带上各项目的当前工单、状态和最近一句要求。

## 决定 9：迁移

- 已有 `engineering_delivery` 每行生成一张单，按创建顺序分配单号；`done` / `cancelled` 只补单号。`UNIQUE(record_kind, record_id)` 保证重复运行不重复开单。
- `workspace_sessions.task_ref` 从行标识改为 `ticket:<key>`；有 `prepared` / `launching` / `unknown` 占用的会话等核对完再改。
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
4. PR 合并时一轮仍在跑：不收尾；这一轮结束且无待跑要求后收尾。
5. `keep-open` 生效时不自动收尾；重开后失效。
6. 未登记仓库里的同名单号 PR 不关联；被摘除的 PR 不重新挂回。
7. 追加与收尾两种提交顺序都不丢要求、不重复汇报。
8. 一轮进行中重启：要求不丢，不重复启动（沿用现有核对）。
9. 迁移运行两次单号不变；同一原生 session ID 的不同行不被合并。
10. 换工具接手：后继会话在原 worktree 启动前，前一轮退出已核实。

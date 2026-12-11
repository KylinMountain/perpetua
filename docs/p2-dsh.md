# P2 模型规划与 DSH

## DSH 执行

使用 Node 24+，运行 `pnpm install --frozen-lockfile` 和 `pnpm build`。将 `PERPETUA_DSH_BIN` 指向绝对可执行路径。已验证 `@deepseek-ai/dsh@0.2.1-alpha.2` 的 headless 入口。正式运行从 DSH 配置读取提供方凭据。未启用 DSH 时，该执行器的任务保留队列。

复跑实验时配置 `PERPETUA_TEST_DSH_BIN` 和 `PERPETUA_TEST_SUPERAGENT_DIR`，后者指向已构建的固定版本 Super Agent，然后运行 `pnpm test`。测试覆盖真实 DSH 本地模拟提供方成功、取消保留、重启防重放和原 Bundle 同载。

正式模型任务、原 Ticket 到 Perpetua 的自动交接、工程测试结果作为独立证据尚待验收。当前验收通过固定文件摘要核验产物。

## 模型提议计划

配置支持 OpenAI Chat Completions JSON 模式的端点，为 `PERPETUA_PLANNER_URL`（包含请求路径）、`PERPETUA_PLANNER_MODEL` 和 `PERPETUA_PLANNER_API_KEY` 设置环境变量。模型接收目标、简述和产物验收边界，返回任务提示和依赖顺序。它不会获取本地文件、执行工具、授权任务或更改 adapter、路径、摘要及预算预留。

目标 JSON 包含 `projectId`、`goal`、`brief` 和 `artifacts` 数组。数组每项包含 `id`、`evidencePath`、`expectedSha256`、`adapter`、`reserveUnits`，也可指定 `timeoutMs` 和 `dueAt`。拒绝未知、重复或缺失的产物 ID，以及指向未排在前面的任务依赖。

```sh
perpetua propose user goal-issue-42 goal.json
perpetua show-plan user goal-issue-42
perpetua authorize-plan user goal-issue-42 3600
```

审批一次绑定持久计划中的任务和项目策略版本。任务到期、依赖完成且预算充足时由 daemon 自动领取。已经持久化的同一事件重试会返回原计划。审批前可在 `show-plan` 核对提示、依赖及验收边界。

## DSH Cordis 桥

先注册目标项目，再启动带 HTTP 端口的 daemon。为 daemon 设置 `PERPETUA_DSH_BRIDGE_PROJECT` 和 `PERPETUA_DSH_BRIDGE_TOKEN`。桥令牌需至少 24 个字符，并与 `PERPETUA_API_TOKEN` 分开。DSH profile 只需要桥令牌。

本地构建或安装后的 Perpetua 包包含 `integrations/dsh-bridge/index.mjs`。在 DSH 的本地 patch 中加上以下配置，按 daemon 端口和安装位置修改。

```yaml
- insert:
    - id: perpetua-dsh-bridge
      name: /absolute/path/to/perpetua/integrations/dsh-bridge/index.mjs
      config:
        origin: http://127.0.0.1:4317
```

在支持这些工具的 DSH 会话中，`perpetua_propose` 接收稳定的 `eventId` 和任务规格，返回任务 ID 和待审批状态。任务规格中的项目和任务 ID 由服务端分配。重复调用 `perpetua_status` 可查询同一事件的状态。桥只接受回环地址和最多 32 KiB 的提案。团队仍使用原来的审批入口。

原 Super Agent Bundle 可同载，保留其原生 Ticket 和会话权限边界。若要复现同载测试，先构建 [固定版本的 Super Agent](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/8c32a9dc5d72c033816c6a8110b37f40cf94fba4)，再用 `PERPETUA_TEST_DSH_BIN=/absolute/path/to/dsh PERPETUA_TEST_SUPERAGENT_DIR=/absolute/path/to/superagent pnpm test` 运行。

### Desktop receipt compatibility

The adapter requires a well-formed `server-response` envelope with the original
RPC ID. The [upstream RPC contract][dsh-rpc-contract] and [turn end reason types][dsh-end-reasons]
were checked at the 0.2.3-alpha.4 source commit; this is not a check of the owner's
installed Desktop. The P2 CI CLI package is pinned separately. If an older Desktop
reply lacks the envelope or RPC ID, the adapter leaves the submitted turn unknown
instead of falling back, retrying or assuming refusal.

One invocation submits one prompt. A cancelled, truncated or reasoning-only terminal
may prove that a turn is over, but not that it delivered a result. A deadline ends
Perpetua's wait only; never issue a session-wide cancel that could stop a newer turn.

[dsh-rpc-contract]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/.agents/notes/archived/architecture/2026-07-19-gui-layering-and-rpc-protocol.md#L205
[dsh-end-reasons]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/core/session/src/types.ts#L193-L209

### Engineering receipt rechecks

Exact Engineering journal checks persist their last evidence and next check time.
After six attempts (5s, 15s, 1m, 3m, then 10m between checks; a busy observer may
run later), a missing terminal stays **unconfirmed** and is not retried automatically.
The owner can select **核对原回执** on its ticket, or POST
`/v1/engineering/recheck-receipt` with the ticket's `reportId` and displayed
`attempt`. This reads that same native turn once, never dispatches or asserts a
stop. A process may still be writing; the workspace remains held until exact
exit evidence settles it. Uncertain provider usage is reconciled independently.
A closed or cancelled ticket applies proof of exit only, never its old output.
This check schedule is
implemented for Engineering; the Editorial and Lab checks are unchanged.

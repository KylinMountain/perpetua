<div align="center">
  <img src="docs/assets/perpetua-mark.png" alt="" width="76" />
  <h1>Perpetua</h1>
  <p><strong>A local workbench for your AI team</strong></p>
  <p>Give your team a task, see who is working on it, and review what they deliver.</p>
  <p><a href="#quick-start">Quick start</a> · <a href="docs/README.md">Documentation</a> · <a href="docs/adr/002-employee-work-orders.md">Employee teams</a></p>
</div>

![Perpetua’s engineering workbench. Two employees are working on export and search in separate Git worktrees, using Codex and Claude Code.](docs/assets/workbench-parallel.png)

*The engineering workbench with sample data. Two employees are working on separate orders in the same repository.*

## From a side project to a story

> Fix Markdown export in Notebook. Once I approve the fix, have the editor write up what we learned.

In the employee roster, assign the fix and choose the editor who should receive it after approval. The secretary tracks the order and surfaces decisions. The editor gets the engineering evidence for the draft.

```mermaid
flowchart LR
    A["You assign the export fix"] --> B["Engineer works in a Git worktree"]
    B --> C["You review the change and test result"]
    C -->|Approve| D["Editor drafts from the evidence"]
    C -->|Request changes| B
```

| In the workbench | What you can do |
| --- | --- |
| **Secretary** | Follow progress, see what is blocked, and approve the steps that need your decision. |
| **Engineering** | Assign named employees using Codex, Claude Code, or DeepSeek Harness. Run two independent orders in separate Git worktrees and review the test results. |
| **Content operations** | Hand accepted engineering work to an editor. The draft carries the original evidence into independent review and can be sent to the WeChat draft box after approval. |

## Quick start

Requires Node.js 24 or later and pnpm 11. From the checkout, run:

```sh
pnpm install --frozen-lockfile
pnpm build
export PERPETUA_CONTROL_TOKEN="$(openssl rand -hex 32)"
printf '%s\n' "$PERPETUA_CONTROL_TOKEN"
pnpm start employee start
```

Open [the local workbench](http://127.0.0.1:7431/) and enter the printed token. Add a project under **设置 → 项目来源**, confirm its charter, and open **员工** to create an employee and assign work.

## Documentation

| I want to… | Read |
| --- | --- |
| Set up the daemon, project discovery, and reporting | [Employee daemon and operations](docs/employee-operations.md) |
| Run the desktop app or configure an execution backend | [Desktop setup](docs/p5-desktop.md) · [Agent adapters](docs/07-agent-adapters.md) |
| Understand approvals, recovery, and how the team is wired | [Employee teams](docs/adr/002-employee-work-orders.md) · [Execution and recovery](docs/25-responsibility-loops.md) |
| Explore the design or see what's next | [Documentation index](docs/README.md) · [Roadmap](docs/08-roadmap.md) |

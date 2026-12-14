<div align="center">
  <img src="docs/assets/perpetua-mark.png" alt="" width="76" />
  <h1>Perpetua</h1>
  <p><strong>An always-on AI secretary for your side projects and content</strong></p>
  <p>Ask for an update, set a direction, or capture an idea in plain language. Perpetua keeps track of the work and brings decisions back to you.</p>
  <p><a href="#quick-start">Quick start</a> · <a href="docs/README.md">Documentation</a> · <a href="docs/00-vision.md">Product vision</a></p>
</div>

![The Perpetua secretary home screen shows a morning brief, a typed question and reply, and a decision card for a WeChat draft.](docs/assets/workbench-secretary.png)

*The secretary home screen with sample data. Ask a question in the text box, review the answer, and confirm a proposed action when needed.*

[Discussion room guide](docs/24-secretary-departments.md#8-讨论室) · [PP-00129 implementation handoff](docs/reviews/PP-00129-handoff.md)

## Start with the secretary

Try **“What needs my attention today?”**, **“Pause Notebook for a week”**, or **“Save an idea for a reading tracker.”** The secretary is a persistent agent with a conversation and its own memory. It can answer from project reports and propose supported actions for you to confirm. Morning and evening briefs bring together progress, blockers, and decisions.

```mermaid
flowchart LR
    O["You"] -->|Ask, give direction, save ideas| S["Secretary agent"]
    S -->|Updates and decisions| O
    S -->|Confirmed actions| P["Projects and ideas"]
    P --> E["Engineering"]
    P --> C["Content operations"]
    E -->|Evidence and blockers| S
    C -->|Draft reviews and results| S
```

| Area | What it does |
| --- | --- |
| **Project portfolio** | Discover projects from local directories, activate the ones you want to advance, and track their goals and commitments. |
| **Engineering** | Check project activity, continue a selected Codex, Claude Code, or DeepSeek Harness session, and run approved work against an independent acceptance check. |
| **Content operations** | Turn reading signals into WeChat topics, draft and independently review articles, approve draft-box uploads, and track reading results after publication. |
| **Employee roster** | Give engineers and editors a name and working instructions. See who accepted a work order, which agent is executing it, and what is waiting for review. |
| **Ideas** | Capture ideas from chat and decide which ones to turn into projects. |

## How engineers and editors work together

From the employee roster, assign a scoped order like **“Fix Markdown export in Notebook.”** Two independent orders in the same Git repository can run in separate worktrees. After you accept the fix, a designated editor can receive the test results, review notes, and Git evidence as material for a draft.

![The engineering view shows two work orders running in separate Git worktrees.](docs/assets/workbench-parallel.png)

## Quick start

### Install on macOS

When a release is published, download the universal `.dmg` from [GitHub Releases](https://github.com/KylinMountain/perpetua/releases), drag Perpetua to Applications, and open it. The app starts its bundled daemon on `127.0.0.1:7431` and connects to the workbench automatically. Local integrations can use the token in `~/.perpetua/control-token` while the app is running. In **设置 → Agents**, choose an installed runtime for the secretary, then type a message in **秘书**.

Windows and Linux desktop packages connect to a separately running daemon. [Desktop setup](docs/p5-desktop.md#桌面壳)

### Run the daemon from source

Use the source checkout for development or to run the daemon on its own. You'll need Node.js 24 or later and pnpm 11.

```sh
pnpm install --frozen-lockfile
pnpm build
export PERPETUA_CONTROL_TOKEN="$(openssl rand -hex 32)"
printf '%s\n' "$PERPETUA_CONTROL_TOKEN"
pnpm start employee start
```

With the daemon running, open [the local workbench](http://127.0.0.1:7431/) in your browser, or launch the desktop app if you have installed it. Enter the printed token. In **设置 → Agents**, choose a local runtime for the secretary. Go to **秘书** and type a message. Add your project directories under **设置 → 项目来源** and activate the projects you want Perpetua to track.

## Documentation

| I want to… | Read |
| --- | --- |
| Set up the daemon, project discovery, and reporting | [Employee daemon and operations](docs/employee-operations.md) |
| Run the desktop app or configure an execution backend | [Desktop setup](docs/p5-desktop.md) · [Agent adapters](docs/07-agent-adapters.md) |
| Understand the secretary, approvals, and recovery | [Secretary and departments](docs/24-secretary-departments.md) · [Execution and recovery](docs/25-responsibility-loops.md) |
| Explore the design or see what's next | [Documentation index](docs/README.md) · [Roadmap](docs/08-roadmap.md) |

## License

Perpetua uses a mixed-license model. The core and other files are available under
the [MIT License](LICENSE), except for the content-creation files listed in
[LICENSE-COMMERCIAL.md](LICENSE-COMMERCIAL.md), which require a separate
commercial license. These components include topic selection, writing, review,
WeChat publishing, and publication analytics. Third-party material retains its
own license; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

The current application imports the commercial components, so the complete
application and its builds are not an MIT-only distribution. The MIT-licensed
files are not yet a separately runnable core. For commercial licensing,
contact [KylinMountain](https://github.com/KylinMountain).

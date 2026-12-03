<div align="center">
  <img src="docs/assets/perpetua-mark.png" alt="" width="76" />
  <h1>Perpetua</h1>
  <p><strong>An always-on AI secretary for your side projects and content</strong></p>
  <p>Ask for an update, set a direction, or capture an idea in plain language. Perpetua keeps track of the work and brings decisions back to you.</p>
  <p><a href="#quick-start">Quick start</a> · <a href="docs/README.md">Documentation</a> · <a href="docs/00-vision.md">Product vision</a></p>
</div>

![The Perpetua secretary home screen shows a morning brief, a typed question and reply, and a decision card for a WeChat draft.](docs/assets/workbench-secretary.png)

*The secretary home screen with sample data. Ask a question in the text box, review the answer, and confirm a proposed action when needed.*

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

### Desktop installers

The [GitHub Releases page](https://github.com/KylinMountain/perpetua/releases) is where desktop installers will appear once a release is published. The release workflow builds a universal macOS `.dmg`, Windows `.msi` and setup `.exe`, and Linux `.deb` and `.AppImage`. These packages install the desktop window, which connects to a separately running Perpetua daemon on port `7431` by default. [Desktop packaging and setup](docs/p5-desktop.md#桌面壳)

### Run the daemon from source

Use the source checkout to start the daemon for the browser workbench or desktop app. You'll need Node.js 24 or later and pnpm 11.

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

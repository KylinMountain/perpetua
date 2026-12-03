<img src="docs/assets/perpetua-mark.png" alt="Perpetua wave mark" width="76" height="76" />

# Perpetua

*Your ideas never stop moving.*

Perpetua is an always-on, goal-driven agent governance system for individuals and small teams. Give it a goal, approve a plan, and let a standalone daemon run approved work within your permissions and budgets. The daemon records what happened and verifies evidence before marking a task complete.

Perpetua integrates with DeepSeek Harness (DSH) and keeps the execution backend configurable. The initial P0–P5 implementation includes the runtime core, governed planning, multiple execution backends, portfolio budgets, and web and desktop dashboards. See the [roadmap](docs/08-roadmap.md) for validation status and remaining work.

## Getting started

Use Node.js 24 or later and pnpm 11.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start --help
```

### Personal AI employee core

The new core starts an authenticated daemon on `127.0.0.1`. Set `PERPETUA_CONTROL_TOKEN` in the daemon and client environments, then start the service and submit a project command from another terminal.

```sh
pnpm start employee start
pnpm start employee command create-project.json
pnpm start employee status
pnpm start employee audit
pnpm start employee schema
```

```json
{
  "version": 1,
  "commandId": "create-research-1",
  "projectId": "research",
  "type": "CreateProject",
  "payload": { "title": "Research", "workspace": "/absolute/path/to/project" }
}
```

The default database is `~/.perpetua/employee.sqlite`. Set `PERPETUA_EMPLOYEE_DB` to select an employee database, and `PERPETUA_CONTROL_PORT` to change the default port (7431). The daemon binds the token to `PERPETUA_OWNER_ID`, which defaults to `owner`. After creation, owner commands include the latest project `expectedVersion` returned by the control API. Each `commandId` is unique per authenticated owner.

Open `http://127.0.0.1:7431/` to use the Employee Owner workbench in a browser, or open the Tauri desktop window after starting the daemon. See the [desktop setup](docs/p5-desktop.md) for custom ports and native builds.

To start from projects you already work on, set one or more project roots with `perpetua employee set-project-roots ROOT...` or in **本机项目发现** in the workbench. Each child directory of a root is a project. A plain directory that groups Git checkouts, such as an organization folder, contributes those checkouts instead. The daemon registers each of them as a draft project as soon as the roots are saved and rescans hourly for new directories; linked Git worktrees are skipped because they belong to their main checkout. A draft does no work until its charter is confirmed. To drop a directory, stop its project; a registered directory is never imported again. Without roots, projects are inferred from session directories and imported by hand.

The daemon attaches local sessions to projects by directory. Sessions come from Codex (`~/.codex/state_*.sqlite`, excluding Guardian reviews and spawned agents), Claude Code (`~/.claude/projects`, `~/.claude.json`) and DSH (`$DSH_HOME` or `~/.dsh`). Registered projects are always listed, including those outside the roots. A session belongs to the project that contains its directory. A worktree elsewhere, including one in an agent's own data directory, falls back to its main checkout. A damaged record file is skipped and reported; the tool's other records are still used. Discovery reads paths, session IDs, timestamps and stored titles. Codex titles are the start of the first prompt. No other conversation text is read. Git origins are shown without credentials. `perpetua employee discover-projects` lists the result, and `perpetua employee import-projects all|WORKSPACE...` creates draft projects for directories outside any root. Repeating an import does not create duplicates. An imported project does no work until its charter is confirmed.

Each project shows where its next piece of work would run. A pinned session is continued first while it is still recorded; a pin whose session is gone is reported and the age rule applies (`perpetua employee pin-session PROJECT_ID codex|claude|dsh SESSION_ID`, or **固定会话** in the workbench). Otherwise the latest session is continued if it is newer than the reuse window. Set the window with `perpetua employee set-session-reuse-days DAYS`; the default is 7 days. Approved engineering deliveries now pass that session to its own Codex, Claude Code or DSH adapter. A new session receives a bounded project snapshot with source references and the previous check result. Roots, the window, pins and actual delivery attempts are stored in the employee database.

In **研发部 → 设置工程目标与验收**, prepare a goal and an existing Node test entry, then approve the secretary's execution card. A scope can permit a single call or a bounded repair sequence with a maximum number of calls and an expiry. The daemon checks before starting, stops once the check passes, and reports unchecked output as unverified. Inspect the saved attempts with `perpetua employee engineering [PROJECT_ID]`. Execution still uses the original project directory; this path does not automatically open a worktree or PR.

Operations drafts now require an independent review of the frozen article, source snapshots and review criteria before upload approval. A daily call limit or unavailable provider quota keeps the original work waiting for a later check. The workbench distinguishes an uploaded WeChat draft from a publicly published article; associating a public article requires a receipt or explicit Owner attestation. New follow-ups use the first, third and seventh publication calendar days in Beijing time. See [the implementation and recovery contracts](docs/25-responsibility-loops.md) for exact scope, interfaces and remaining work.

Desktop notifications have durable delivery records and bounded retries. `perpetua employee notifications` lists them; `perpetua employee retry-notification FEED_SEQUENCE` explicitly retries an exhausted or uncertain delivery. An accepted notification means the system channel accepted it, not that it was read. `PERPETUA_NOTIFY=0` records notifications as intentionally suppressed.

Use `CaptureIdea` to record an idea and `ConfirmCharter` to activate the project, accountable employee responsibility, first goal, and commitment in one transaction. The daemon lists captured ideas through `perpetua employee ideas`. The command schemas are available from `perpetua employee schema`.

`employee inbox` shows unadopted ideas, current publication decisions, unresolved risks and the latest project briefs. `employee briefs [AFTER_SEQUENCE]` reads immutable operating reports on the charter's report cadence, including verified outputs, outcomes, commitments, measurement updates and budget exposure. After downtime the next report covers the unreported events and records how many report windows were skipped.

For a `recurring` or `maintenance` goal, set `recurrence: { "periodMs": 86400000 }` to enable durable commitment windows. A new charter uses its first commitment's due time as the cadence boundary. Each later window has its own commitment and evaluation. After downtime or pause, the daemon opens the current window, records how many complete windows were skipped, and keeps existing pending or overdue commitments visible.

A goal with `criteria: { "kind": "fixtureValue", "expected": "verified-record" }` can use an explicit `fixture.write` mandate. The daemon writes an artifact in its data directory and independently verifies it before recording an outcome. An accepted artifact can fulfill a commitment. Closing an achievement goal requires an explicit `VerifyOutcome` command against a matching outcome. The [implementation roadmap](docs/08-roadmap.md) tracks validation and real backend integration.

To exercise simulated operations, use `ProposeFixturePublication` with an active goal, content revision, fixture channel and measurement windows. `employee status` shows the exact digest to send with `ApproveFixturePublication`. A publication and each measurement window use one project budget unit. `fixture.receipts.v1` measures the local synthetic receipt. Review the published receipt, measurement commitments and verified values in `employee status`.

For an unresolved fixture publication, `employee status` shows the scheduled receipt recheck and the latest reason. After automatic rechecks stop, an owner can use `RecheckFixturePublication` to look up the same operation again. Rechecks read the original receipt and settle its existing reservation.

Use `employee reports [AFTER_SEQUENCE]` to read fixture measurement reports in order. `RecordFixtureMetricRevision` accepts a synthetic source revision from the authenticated owner, tied to the exact publication, receipt, metric and window. `employee status` shows the latest reading and its source. Reports retain the original value and link any correction back to the preceding version.

Use `GrantFixtureSource` to authorize a local fixture feed per project, then `employee ingest SOURCE_ID EVENT_JSON` to submit synthetic observations. `employee schema fixture-source-event` prints the event contract. When `employee sources` reports a replay watermark, resend events in order starting after the committed cursor, through `replayThrough`. `employee observations` shows captured observations with project scope and freshness.

To submit observations from DSH, configure `PERPETUA_DSH_BRIDGE_SOURCE`, `PERPETUA_DSH_BRIDGE_PROJECT` and a separate `PERPETUA_DSH_BRIDGE_TOKEN` on the Employee daemon. Grant that source to the configured project alone. Load `integrations/dsh-employee-bridge/index.mjs` in the DSH profile with its `origin` set to the daemon's loopback HTTP address and pass the bridge token to DSH. The native tools are `perpetua_observe` and `perpetua_source_status`; the Owner token stays with the control client.

The built-in local fixture node uses two execution slots by default. Set `PERPETUA_LOCAL_SLOTS` when starting the daemon to choose 1–16 slots. `PERPETUA_LOCAL_PROJECTS` can limit the node to a comma-separated list of project IDs owned by the daemon's configured owner. `employee status` shows the capacity and which dispatches await a safe release. The local driver runs only the built-in simulated tasks.

### Existing runtime walkthroughs

Follow the [runtime walkthrough](docs/p1-core.md) to register a project and complete a local fixture task. See [model planning and DSH](docs/p2-dsh.md) to configure a planner and connect a DSH profile.

See [execution backends](docs/p3-adapters.md) for Codex, Claude Code, and ACP, [portfolio operations](docs/p4-portfolio.md) for budgets and usage receipts, and [web and desktop setup](docs/p5-desktop.md) for installation and remote access.

## Documentation

- [Vision](docs/00-vision.md) and [requirements](docs/01-requirements.md)
- [Architecture](docs/03-architecture.md) and [domain model](docs/04-domain-model.md)
- [Governance](docs/05-governance.md), [runtime](docs/06-runtime.md), and [agent adapters](docs/07-agent-adapters.md)
- [Roadmap](docs/08-roadmap.md), [reference research](docs/02-reference-research.md), and [license review](docs/09-license-review.md)

Most design notes and walkthroughs are currently in Chinese.

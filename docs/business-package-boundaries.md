# Perpetua business packages and entitlements

The design is a modular monolith: one repository, one application and deployment, one SQLite database, with separate source packages for each business capability. Package boundaries are enforced in code, not by shipping separate binaries. All business packages use the same message and receipt protocols and the same task and execution-attempt state machine. Splitting a business package must not change those contracts.

| Package | Owns | Can run without |
| --- | --- | --- |
| `execution-core` | IDs, version/authority checks, inbox and outbox, execution attempts, cancellation/settlement, budget reservations, artifact/receipt references | All business modules and branded UI |
| `assistant` | Web/Feishu-facing messages, command registration, explicit scope/approval and status replies | Any particular business module |
| `lab` | Idea records, research and report acceptance | Engineering (prototype bridge optional) and editorial |
| `engineering` | Repositories/worktrees, changes, evidence and review/acceptance | Lab and editorial |
| `editorial` | Source material, draft/review/revision, delivery of Markdown and other output | Lab, engineering, WeChat publishing |
| `wechat-draft-box` | Channel-specific account, approved upload adapter and draft-box receipts | Research and engineering; it is an optional extension of editorial |
| `host` | Composition, command/route registration, migrations, UI entry points and policy wiring | No assumption that every optional module is installed |

## Dependency and rollout rules

- Business packages provide services through registered commands and expose immutable, versioned result references through ports. A business package does not import another department's worker or query its private tables. The host wires bridges such as Lab report → editorial material or accepted engineering proof → editorial. If a bridge or target package is absent, report exactly that; the originating work stays usable and no child task, budget or approval is fabricated.
- Put runtime helpers in the shared package; keep durable domain state and domain migrations with its owning module. Keep historical schema numbers stable and compose existing migrations. Never uninstall by dropping historic data. Disabled features stop new execution immediately, still reconcile exact already-enqueued work, and allow owners to read/export their history.
- Change components in this order: extract dependency-free helpers/ports and enforce the import boundary; move domain implementations, public service interfaces, and versioned migrations into internal workspace packages; test full and reduced module registration through the same host in CI. Package folders alone are not evidence that the profiles actually work.
- Current code is still a single pnpm workspace package. The first extraction removes Lab's import of an editorial-specific model JSON helper; business package manifests and independently enabled app profiles are not yet implemented.

## Future licensing option (not part of this change)

A seven-day editorial trial is an option, not a product decision. If introduced, expiry should block new editorial actions at their business entry points without changing message or receipt handling, interrupting other modules, or denying access to existing drafts and exports. Do not add trial clocks, payment integration, or separate installers in this refactor.

Charging is not the same as permission to publish.

The host should provide an entitlement port such as `canUse(owner, feature, project, operation)`. A plan purchase can allow the `editorial.compose` feature; it does not authorize posting as the owner. External actions still require a separate authorization bound to the exact current content, action type, recipient account, and approved version. Missing publisher entitlement or account should not prevent writing, reviewing, or exporting Markdown.

Check entitlement for feature discovery, at command entrance **and again before committing launch**. Never rely on hiding a button. Bill accepted actions under stable operation identity: do not bill duplicate messages, stop-before-launch, polling, deterministic status checks, or failed acknowledgment retries as new work. On entitlement revocation, block new work; treat already-launched spend and late receipts as auditable settlement, not renewed permission or a new result. Record usage separately from invoicing. This document sets no prices and does not enable payments.

Acceptance profiles: editorial-only can import sources, write, review and export without Lab/engineering/publisher; publisher disabled cannot upload even if the UI is bypassed; Lab-only can research and receive reports without an editor; engineering-only can change and verify a project independently; all-enabled flows share the same execution and history without double billing or double launch.

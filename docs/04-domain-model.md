# Domain model

This is the target model for the two loops in the [architecture](03-architecture.md). Some concepts map to existing rows or events. See the [implementation audit](personal-employee-gap.md) for the actual schema and gaps.

| Concept | Responsibility and relationships |
| --- | --- |
| Human Owner / Portfolio | One owner sets strategic priorities, shared caps, attention preferences, and rules for delegation across projects. Portfolio selection compares eligible goal actions. |
| Project / Stewardship record | Durable project identity, authorized workspaces and integrations, goals, current constraints, project memory, and next review conditions. A project pause gates new work across its scope. |
| Goal / Gap assessment | A goal belongs to a project and has a baseline, intended outcome, acceptance criteria, cadence or deadline, and lifecycle. An assessment compares current evidence with those criteria and records residual gaps, uncertainty, and the last meaningful change. |
| Plan / Task | A plan records a choice among alternatives. A task is a bounded unit with a goal or explicit standalone scope, prerequisites, expected contribution, approved evidence checks, and resource estimate. An optional milestone groups outcomes when useful. |
| Mandate / Decision request | A versioned grant defines delegated scope and resource limits. A request records the exact proposed action or tradeoff, evidence, expiry, affected dependencies, and the choice made by the owner. A pending request is neither permission nor a portfolio pause. |
| Dispatch / Reservation | One execution attempt references a task, adapter, workspace, expiring claim, and external session when available. A reservation accounts for committed resources until settlement or reconciliation. A retry preserves the earlier attempt and its evidence. |
| Evidence / Task outcome | Evidence carries source, time, relevant revision or input, verifier, result, and artifact references. A task outcome records the action result, effect status, and evidence verdict. Goal Review uses it in a separate gap assessment, which can find progress, no progress, regression, or insufficient evidence. Rejected and inconclusive evidence remain available. |
| Project memory / Executive report | Memory retains versioned observations, decisions, outcomes, and failed approaches linked to their sources. A report is a dated view of progress, risks, costs, next actions, and decisions across projects. Delivery status is tracked separately. |

## State and identity

- A goal can be **active**, **paused**, or **closed**. An active goal can have work in progress, a scope-limited decision wait, a scheduled review, or a diagnosed stall. Store the reason and affected work. Closure records whether the goal was achieved with evidence, withdrawn, or superseded. Only close on the owner's decision or under explicit authority with sufficient goal evidence.
- A task starts **proposed**, can be authorized into **queued**, then is **running** under a dispatch. Completion requires evidence verification and valid authority at settlement. Blocked, failed, cancelled, and unknown outcomes retain their reason. An **unknown** dispatch holds its reservation and conflicting workspace until its effects are reconciled.
- Use stable project and goal IDs to link plans, wakes, decisions, and evidence. Goal titles and adapter session IDs are descriptive references. Task and dispatch IDs remain distinct. State changes and associated audit events commit together where the daemon owns both. External effects require their own reconciliation and delivery identity.

Current durable goals store an ID, project, title, criteria, and optional close timestamp. Goal planning records link plans to goal IDs. The existing task contract still carries a goal string, and standalone tasks need no durable goal. Goal assessments, decision records, and curated memory are target concepts.

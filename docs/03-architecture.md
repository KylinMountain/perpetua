# Architecture

The architecture follows the [product goal](00-vision.md#product-goal). Project stewardship holds responsibility for goals across the portfolio, including when there are no runnable tasks. Task execution supplies governed actions and evidence to that loop.

```text
Human Owner
    |  strategy, goals, mandates, key decisions
    v
Portfolio + Project Stewardship  ---->  Executive reporting / decisions
    |  proposed action + evidence contract           ^
    v                                               |
Deterministic Governance Kernel                     |
    |  admitted task + reservation                   |
    v                                               |
Execution: dispatch -> adapter -> verify -> settle --+
    |                                        |
    +-------- durable runtime and store -----+
```

## Project stewardship loop

A project event, goal review timer, verified or failed outcome, or owner decision wakes the relevant goal. Load a bounded project brief, evidence, open dependencies, and governing limits. Reassess the goal gap and check for a stall. Form alternatives, including waiting, and select eligible work across the portfolio. Record the reasoning and expected evidence. Submit a proposal to governance, request a narrowly scoped decision, close under delegated criteria, or schedule a review. Feed accepted outcomes, failure evidence, and newly learned constraints back into project memory and the next evaluation.

This loop owns the question of **what is worth doing next**. A successful dispatch may leave the goal unchanged. A follow-up can be a different task, a change of approach, a deliberate wait, or an evidence-backed closure. A decision wait is attached to the affected action or dependency, so other eligible goals can proceed.

## Task execution loop

Take an authorized, due task with satisfied dependencies. The governance kernel checks scope, policy version, mandate, resource caps, workspace availability, and reservation before dispatch. The runtime claims the work, runs an adapter, captures a result and evidence, verifies the evidence independently, and atomically settles the run and records its audit trail. When a worker disappears with uncertain external effects, reconcile before retry. Durable outcome events connect the two loops. A task completion has no authority to decide the next task.

## Boundaries and stack

- **Governance** owns admissibility and can be replayed from persisted inputs and policy. The planner and adapters supply proposals and observations. A model judgment needs supporting evidence before it can be credited as progress.
- **Always-on runtime** owns durable claims, timers, retries, state transitions, and delivery. The daemon is authoritative. CLI, Web, Desktop, and DSH are clients or execution integrations. A disconnected client or ended agent session leaves project responsibility with the daemon.
- **DSH Native, Runtime Agnostic.** Support DSH profiles and Cordis integration as first-class paths. DSH Ticket, Assignment, or Session identifiers can be linked as context. Goal, policy, budget, and outcome state stay in Perpetua. Codex, Claude Code, ACP, and fake adapters use the same execution boundary.
- **TypeScript First, Daemon First.** Start with a modular single-host TypeScript daemon and transactional SQLite. These responsibilities are logical boundaries. Add Rust for supervision, isolation, desktop integration, or packaging when a concrete need warrants it. See [ADR-001](adr/001-stack.md).

The [domain model](04-domain-model.md), [governance rules](05-governance.md), and [runtime behavior](06-runtime.md) define the contracts between the two loops.

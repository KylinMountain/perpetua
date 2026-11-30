# Architecture

Perpetua takes responsibility for goals across a portfolio, including when no task is running. The [product goal](00-vision.md#product-goal) determines the architecture. Projects and goals are the entry point for routine work. DSH, Codex, Claude Code, and ACP provide execution behind an adapter.

```mermaid
flowchart TD
    Owner["Human Owner"] -->|goals and priorities| Portfolio["Portfolio"]
    Owner -->|mandates and hard limits| Policy["Governance Kernel"]
    Signals["Project events and due reviews"] --> Review["Project Stewardship / Goal Review"]
    Portfolio -->|review capacity| Review
    Memory["Project Memory"] -->|observations, evidence, decisions| Review
    Review -->|evidence and remaining gap| Planner["Autonomous Planning"]
    Planner -->|candidate action or wait recommendation| Review
    Review -->|proposed action and expected evidence| Policy
    Review -->|assessment and next review condition| Memory
    Policy -->|decision required| Decisions["Decision Center"]
    Owner -->|reply to request| Decisions
    Decisions -->|owner reply| Policy
    Decisions -->|decision wake| Review
    Policy -->|eligible candidate| Portfolio
    Portfolio -->|selected for capacity| Admission["Governance admission and reservation"]
    Admission -->|authorized task| Execution["Execution via adapter"]
    Execution -->|result and evidence| Verification["Independent verification"]
    Verification -->|durable outcome and goal wake| Review
    Verification -->|evidence and outcome| Memory
    Decisions --> Reporting["Executive Reporting and attention policy"]
    Memory --> Reporting
    Portfolio -->|priorities and resource usage| Reporting
    Reporting -->|digest or priority decision| Owner
```

The Governance Kernel owns both policy classification and final admission in the diagram. The [always-on runtime](06-runtime.md) persists state and drives every loop. The diagram shows responsibilities within the daemon.

## Authority and durable state

| Responsibility | Decision or state it owns |
| --- | --- |
| **Project Stewardship / Goal Review** | The project brief, goal lifecycle, remaining gap, last meaningful change, diagnosed stall, and next review condition. Review compares verified observations against the goal criteria. It records progress, no progress, regression, or insufficient evidence. |
| **Autonomous Planning** | Candidate actions and their tradeoffs, including wait, change approach, and propose closure. Each candidate carries its goal, prerequisites, expected contribution, cost estimate, and evidence contract. Choice of proposal grants no execution rights. |
| **Portfolio** | Which projects get review capacity and which eligible actions receive execution capacity. Compare strategic priority, urgency, expected contribution, dependencies, waiting time, and available resources. Record the selection and deferral reasons. The kernel enforces hard limits. |
| **Governance Kernel** | Whether a candidate is eligible, requires an owner decision, or is denied. At admission, recheck policy, mandate, decision validity, dependencies, workspace conflicts, and capacity. Admit and reserve atomically. Record the rules and inputs used. |
| **Decision Center** | A durable request bound to a particular proposal, affected dependencies, expiry, and policy version. It records the reply and wakes reevaluation. Only the kernel can translate a valid reply into authority. |
| **Task Execution and Verification** | Dispatch identity, claim, adapter and session reference, usage, effect status, and evidence verdict. The verifier checks what the task claimed to accomplish. A task verdict is input to Goal Review, which decides whether the goal gap changed. |
| **Project Memory** | Attributable project facts, owner decisions, verified outcomes, and unsuccessful approaches. Record source and time. Build a bounded view for each review or dispatch. The context survives a change of session or adapter. |
| **Executive Reporting** | A view of verified changes, stalled or deferred work, resource use, next actions, and decisions for the owner. Deduplicate and batch with the attention policy. Persist delivery and retries. |

## Project stewardship loop

1. Wake the relevant goal on a due review, project change, recorded outcome, or owner decision. Plan review capacity across the portfolio and load the current mandate, goal criteria, observations, and known dependencies.
2. Assess the remaining gap and look for repeated ineffective approaches, stale evidence, and elapsed review windows. Plan from that assessment. If no eligible action has enough expected value, persist the reason and the date or event that should trigger reconsideration.
3. Classify the candidate against authority and policy. If it needs an owner decision, create a request for that proposal and hold its dependent actions. Continue evaluating the other candidates and goals. When the owner replies, reassess the proposal against current facts and policy before admission.
4. Allocate capacity for eligible actions. The kernel rechecks and reserves at admission, including when capacity or authorization changes between selection and launch. Apply the same mandate and budget boundaries to external observations and planning work where they consume resources or access project data.
5. Revisit the goal when an outcome is recorded. Preserve the evidence and the previous approach, compare with the starting gap, and choose the next action, new approach, review condition, or closure. Feed the conclusions and open decisions into the next executive report.

## Task execution loop

A worker claims an admitted task and launches a configured adapter within its approved scope and limits. The adapter returns observations, usage, and a terminal or unknown status. If it reports success, an independent verifier checks the declared task criteria against the relevant input or revision. The runtime settles the reservation, records the outcome and evidence, and durably wakes the owning goal in the same transaction. Failures and uncertainty also go back to Goal Review. An unknown external effect retains its reservation and any conflicting workspace claim until reconciliation.

A task can finish successfully while the goal makes no progress. For example, a formatting fix can pass its check while the clean-install check still fails. Goal Review keeps that gap open and uses the evidence to choose the next step. Meanwhile, a newsletter awaiting publishing approval consumes no execution slot, and its other authorized work remains eligible. The executive report shows the verified changes and the publishing decision separately.

## Runtime and stack

- **Always-on runtime.** The daemon owns durable timers, wakes, claims, state transitions, and delivery. CLI, Web, Desktop, and integrated clients submit input or display state through the daemon. A client closing or an agent session ending does not end stewardship.
- **DSH Native, Runtime Agnostic.** Support DSH profiles and Cordis integration as first-class paths. Link DSH Ticket, Assignment, or Session identifiers for context. Perpetua owns goal, policy, budget, and outcome state. Each adapter receives an authorized task with the relevant context and evidence requirements.
- **TypeScript First, Daemon First.** Start with a modular single-host TypeScript daemon and transactional SQLite. Add Rust for supervision, isolation, desktop integration, or packaging when a concrete need warrants it. See [ADR-001](adr/001-stack.md).

See the [domain model](04-domain-model.md), [governance rules](05-governance.md), and [portfolio handoff acceptance](acceptance-criteria.md#portfolio-handoff). The [implementation audit](personal-employee-gap.md) maps this design to current source and tests.

# Roadmap

Product milestone gates follow the [acceptance criteria](acceptance-criteria.md). The earlier P0–P5 milestones record research and supporting infrastructure. Read the [source and test audit](personal-employee-gap.md) before interpreting an earlier milestone as a product acceptance result.

## Current foundation

| Milestone | Retained result and limits |
| --- | --- |
| P0 | [DSH](research/dsh.md) and [Paperclip](research/paperclip.md) source audits, [always-on research](research/always-on.md), [reuse analysis](research/reuse.md), and a [pinned DSH integration experiment](research/dsh-integration.md). The workspace and CI are in this repository. |
| P1 | [Runtime core](p1-core.md) for durable task intake, approval, reservations, fake execution, verification, and recovery. |
| P2–P3 | [DSH](p2-dsh.md), [Codex, Claude Code, and ACP](p3-adapters.md), and bounded model proposal. Fixture and live-provider evidence differ by backend. |
| P4–P5 | [Shared budgets, receipts, and reports](p4-portfolio.md) and [Web/Desktop operation](p5-desktop.md). Budget aggregation and status views are foundations for portfolio stewardship. |
| Goal pilot | Goal start and closure, durable wakes, catalog-based continuation, revocable mandates, independent Git patch check, and durable scheduled webhook delivery. See the [runbook](always-on-delivery-plan.md). |

## Product delivery gates

| Gate | Deliverable | Exit evidence |
| --- | --- | --- |
| A. Two-project stewardship | Use the existing store, worker, and fake adapter. Persist goal reviews, observations, gap and stall assessments, project memory references, and plan-or-wait decisions. Choose an action from observations and goal criteria. Schedule across two independent projects from the first slice. | S1, S3–S5, and the proposal-wait portion of S2 with controlled time. One goal advances during owner silence and during another project's proposal wait. Gate B completes the decision-request behavior in S2. New evidence changes the chosen action. Repeated failure or zero useful work produces a bounded response. |
| B. Delegation, recovery, and owner attention | Extend existing admission rules and reservations with scoped action policy and durable decision requests. Add attention limits and executive reporting over verified changes. Reuse the outbox, and preserve goal context across runtime and adapter changes. | S2 and S6–S9 with injected faults. Verify policy and budget boundaries, progress for unaffected work, restart continuity, decision deduplication, and summaries that trace to evidence. |
| C. Controlled real work | Use a disposable repository with owner-approved scope and an independent engineering verifier. Pair it with a second project to exercise an approval boundary. Run the same contracts with configured DSH, Codex, or Claude adapters as their validation permits. | S10 with two evidence-backed review cycles, a restart, and a retained trace. Label each real adapter and provider actually exercised. |

A longer soak can measure stability, costs, and interruption rates once these gates pass. It is optional for initial acceptance. P6–P8 planning in the [pilot record](always-on-delivery-plan.md#historical-delivery-order) is superseded by these product gates.

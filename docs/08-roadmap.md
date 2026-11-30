# Roadmap

The destination is the [product goal](00-vision.md#product-goal). The owner hands over ongoing responsibility for several projects and returns to verified progress and the decisions that require their judgment. The [portfolio handoff](acceptance-criteria.md#portfolio-handoff) is the product acceptance. The gates below are steps toward that outcome.

## Delivery gates

| Gate | Deliverable | Exit evidence |
| --- | --- | --- |
| A. Two-project stewardship | Assess goal gaps and stalls, record useful observations and outcomes, choose a next action or deliberate wait, and allocate capacity across two independent projects. | S1, S3–S5, and the proposal-wait portion of S2 with controlled time. An authorized goal advances during owner silence and another project's proposal wait. New evidence changes the selected action. Repeated failure or zero useful work produces a bounded response. |
| B. Delegation, continuity, and owner attention | Complete the decision lifecycle, enforce delegated action scope and portfolio resource limits, preserve project memory across runtime and executor changes, and deliver executive reports within the attention policy. | S2 and S6–S9 with injected faults. Verify policy and budget boundaries, progress for unaffected work, recovery and memory continuity, decision deduplication, and evidence-backed reporting. |
| C. Product acceptance on controlled real work | Exercise the whole portfolio handoff. Use a disposable repository with owner-approved scope and an independent verifier, and a second project with a genuine approval boundary. Exercise configured DSH, Codex, or Claude adapters within their validated scope. | S10 and an integrated handoff trace spanning owner silence, verified progress, the pending decision, restart and executor change, and an executive report. Record which adapters and providers were exercised. |

The team can reuse or revise existing components according to how well they serve these behaviors. A longer soak can measure stability, costs, and interruptions after the initial functional acceptance.

## Retained implementation and research

| Milestone | Retained result and limits |
| --- | --- |
| P0 | [DSH](research/dsh.md) and [Paperclip](research/paperclip.md) source audits, [always-on research](research/always-on.md), [reuse analysis](research/reuse.md), and a [pinned DSH integration experiment](research/dsh-integration.md). The workspace and CI are in this repository. |
| P1 | [Runtime core](p1-core.md) for durable task intake, approval, reservations, fake execution, verification, and recovery. |
| P2–P3 | [DSH](p2-dsh.md), [Codex, Claude Code, and ACP](p3-adapters.md), and bounded model proposal. Fixture and live-provider evidence differ by backend. |
| P4–P5 | [Shared budgets, receipts, and reports](p4-portfolio.md) and [Web/Desktop operation](p5-desktop.md). Budget aggregation and status views are foundations for portfolio stewardship. |
| Goal pilot | Goal start and closure, durable wakes, catalog-based continuation, revocable mandates, independent Git patch check, and durable scheduled webhook delivery. See the [runbook](always-on-delivery-plan.md). |

The [implementation audit](personal-employee-gap.md) records the source and test evidence for this foundation. P6–P8 planning in the [pilot record](always-on-delivery-plan.md#historical-delivery-order) is superseded by the delivery gates above.

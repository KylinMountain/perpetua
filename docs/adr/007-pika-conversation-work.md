# ADR 007: Keep Pika conversations, Work, and delivery independent

Status: accepted design direction ([RFC #150](https://github.com/KylinMountain/perpetua/pull/150)); rolled out incrementally. A passing test for one path does not establish deployment or cover the other paths.

## Context

In real use, an inconclusive model turn or a missing execution receipt could make a later message wait. A valid draft or report could exist before the workbench knew it. Checking progress should not require the owner to inspect DSH, create another ticket, or resend the same request.

## Decision

- One contextual secretary interprets natural language. Commands are explicit tool calls after that interpretation, not keywords in the owner's messages.
- Work is the durable business record. A successful local commit acknowledges registration; it does not claim the worker started. Exact status reads use the same records as the board and need neither a model nor an execution slot.
- The daemon schedules committed work and reconciles worker receipts separately. A wake-up is a hint, not the queue. Delivery has its own result; an uncertain send is not a completed business action or a reason to resend.
- Reuse the existing SQLite database, department records, and execution protections. Do not introduce an extra secretary, message service, or competing ticket ledger.

## Tradeoffs

Keeping the durable boundaries inside one daemon avoids coordinating another service. It does not make an ambiguous status question answerable without context, or prove a provider call or channel send stopped just because it timed out. An uncertain external effect must be reconciled against its original identity before retrying.

## Verification

Verify the split from the owner's entry points: hold a secretary model turn and a worker, query a known ticket, and verify it does not create new work. Verify restart/replay against persisted identities and artifact versions. Before treating the RFC as implemented end to end, require the real Feishu and DSH paths and the research, engineering, and draft workflows in RFC #150, not just scripted fixtures.

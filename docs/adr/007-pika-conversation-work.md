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

For an earlier secretary turn with an **unknown external outcome**, keep its original invocation, workspace, and receipt identity. Test ordinary new owner text (no ticket key, slash command, or special phrase) in the same conversation. If a fresh context is needed for the same logical secretary, it may read only facts allowed for this binding and must not reuse the old writable mailbox. In the read-only recovery case, communicating known progress is allowed but new work must not be reported as admitted. Releasing the old result later may settle only that old attempt. Also test an unrelated binding and verify it cannot receive the older thread's conversation or late response.

For DSH, a read-only recovery answer uses a fresh local headless context with app tools disabled. It must not silently switch to the headless default when the configured provider/model cannot be carried over. If the model cannot be used, report that the new message did not run any operation; precise Work status remains available. A detached, unresolved prior turn is distinct from a live coordinator that has not reached its deadline. This recovery path does not approve new work or replace real Feishu/DSH acceptance.

Feishu direct-message context can span differently rooted messages in the same verified chat, account, and binding generation. The raw provider message/thread identity is still authoritative for delivering the answer and reconciling the original round. A read-only answer must not turn text into an attachment upload.

The recovery call uses the current explicitly mapped DSH Desktop **default**, not a claim about the model selected in an earlier native session. Perpetua does not adopt the resulting headless session as the secretary's writable conversation. If a recovery invocation's own execution/cost remains unknown, do not start a second one just because the original conversation settled or the calendar rolled over.

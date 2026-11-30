# P0.1 DSH source audit

Pinned upstream: [8c32a9dc5d72c033816c6a8110b37f40cf94fba4](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/8c32a9dc5d72c033816c6a8110b37f40cf94fba4). Root LICENSE inspected: MIT, Copyright (c) 2026 DeepSeek Harness Team. Static inspection only; no upstream code copied or tests run.

## Verified call chain

1. `src/core/engine.ts`: `Engine.receive` wraps `Intake.receive` in `repo.atomic`. `Intake.receive` normalizes timestamps, deduplicates trigger IDs, checks source scope, records correlations, fans out to subscriptions, queues unowned triggers for evaluation.
2. `Engine.evaluateDue` calls `Evals.due` and `Evals.start` transactionally. `Evals.start` checks `policy.gate`, batches pending triggers, stores policy version and evaluation ID, calls assessor port. `Evals.decide` rejects stale eval IDs; inferred acceptance requires enabled rules (line 152); policy version checked at line 285. Mandate scope derives from assessment outcome at line 310; `tickets.create` at line 314.
3. `src/core/tickets.ts` `Tickets.create` persists ticket and initial assignment, subscribes threads, queues acknowledgement and calls executor.start. `src/executor/dsh.ts` lines 264–265 enqueue launch keyed by assignment ID; launch at line 424, session ensure at 441. Session identity is ticket-scoped (`workerSessionId`).
4. `src/core/assignments.ts` `started`, `delivered`, `report`, `interrupted` maintain assignment state, delivery and attention. Recovery note instructs worker to inspect worktree/GitHub before repeating operations; this is not a deterministic external idempotency guarantee. Ready reports can complete tickets subject to followed-thread closure; Perpetual requires independent evidence verification.

## Persistence and runtime

`src/app/store.ts` uses node:sqlite DatabaseSync, WAL and synchronous=FULL; schema 11 with trigger/thread/ticket/decision/outbox/effect tables and generated active-set indexes. `src/app/runtime.ts` extends Cordis Service, locks state directory with proper-lockfile before opening SQLite. `src/app/effects.ts` enqueue coalesces by kind/key, increments generation, uses per-kind concurrency and backoff; completion deletes only matching kind/key/seq/generation (lines 134–135). This protects newer queued payloads from stale completion, not distributed worker fencing. `src/core/ports.ts` separates repositories, assessor, policy, executor and outbox; synchronous ports queue work inside commands. `src/app/cards.ts` and `resources.ts` provide bounded previews and paginated resources.

## Perpetual decisions (proposed)

| Component | Approach | Reason |
|---|---|---|
| Engine transaction boundary / ports | Adapt design | Good separation; Perpetual commands need project/goal/mandate/budget checks |
| Intake | Adapt design | Preserve source identity, dedup and context/authority separation; add project routing |
| Evals/Tickets | Redesign | Trigger-centric admission is not goal planning; model-supplied scope must be constrained by deterministic mandate |
| Effects | Candidate for extraction | Small queue pattern; inspect Store/HealthBoard coupling and add lease/fencing/reconciliation before reuse |
| DshExecutor | Adapter candidate, not generic runtime | Cordis, DSH session, store, workspace and effects coupling; isolate in DSH bundle |
| Cards/resources | Adapt design | Bounded context and explicit resource reads |
| Store | Independent schema | Goal, budget, approval and evidence constraints differ; node:sqlite is a candidate |

DSH package declares Node ^22.19.0 or >=24, pnpm 11.7.0, DSH ^0.2.1-alpha.2, Cordis 4.0.5-alpha.1. Pin experiment dependencies. Do not assume SDK compatibility with installed versions. Runtime extends Cordis; Perpetual daemon must remain independent of that lifecycle. Bundle bridge should authenticate commands and never write daemon DB directly.

## Remaining verification

Read full launch handler, session lifecycle, policy implementation, transaction/afterCommit implementation and upstream tests. [P0.5 experiment](dsh-integration.md) has verified the authenticated proposal/status boundary and co-mount. Validate the original Ticket handoff, external source delivery and production DSH session recovery before enabling them. Review transitive dependencies and preserve notices before any source extraction. P0.1 static call-chain baseline delivered; runtime verification and extraction approval remain open.

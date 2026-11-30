# Always-on runtime

The independent daemon retains state across owner absence, client exit, and agent sessions. A sleeping or offline host cannot execute work. When it returns, the runtime should resume from durable state and reevaluate what is due.

## Wake, execute, deliver

- **Stewardship wakes.** Persist a stable trigger identity and goal reference. Target triggers include goal start, relevant project changes, outcomes, decisions, and goal review timers. Timer identity includes the scheduled occurrence. Coalesce missed or stale reviews and bound catch-up work. Persist a proposal, justified wait, or reassessment outcome together with completion of the wake. Planning and execution have separate claims. A planning retry can repeat a model call, while a committed wake yields one persisted result.
- **Execution.** Keep due time, prerequisites, approval, and reservations durable. Claim before starting an adapter, fence updates with the current lease and claim identity, and capture timeouts and cancellation. Commit evidence, settlement, and any follow-up wake together. If a run may have changed external state, retain its reservation and block conflicting use until reconciliation. Never blindly replay an unknown external effect.
- **Reporting.** Persist report generation and the delivery job in one transaction. Retry delivery with a stable identity and expose undelivered or exhausted jobs. A receiver that supports deduplication can apply each report once. A successful HTTP acknowledgment says the receiver accepted a report, independent of whether the owner read it.

## Current runtime boundary

The [daemon](../src/cli.ts) runs execution workers plus optional catalog planning and webhook delivery loops. The [SQLite store](../src/store.ts) uses WAL, migrations, transactional claims and an audit stream. The store accepts an injected clock, while worker sleeps and external process timing still run on real time. Goal start and verified plan completion enqueue planning wakes. Due task times and the report schedule are separate from goal review timers. A failed dispatch is recorded, but does not wake goal reassessment. Manual reconciliation is available for ambiguous executions.

Track time since last verified goal change, time in decision wait, planning failures, resource exposure, and report delivery alongside runtime health. The [acceptance scenarios](acceptance-criteria.md) exercise the two loops with controlled time and outcomes, and the [pilot runbook](always-on-delivery-plan.md) describes the currently runnable slice.

# Bounded goal pilot and delivery record

The historical baseline and P6–P8 schedule below are superseded by the [product roadmap](08-roadmap.md) and [acceptance criteria](acceptance-criteria.md). Keep them as an audit record. The walkthroughs describe bounded capabilities available in the repository. See the [implementation audit](personal-employee-gap.md) for current limits.

## Historical baseline

The P0 research notes cite [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents) and [Effective harnesses for long-running agents](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents). The first describes the wake and delivery cycle. The second describes progress records and work that can be independently checked across sessions. The tables below distinguish current behavior from planned work.

| Primitive | Current behavior | Pilot requirement |
| --- | --- | --- |
| Event inbox | Submissions deduplicate by source and event ID. The daemon claims authorized execution tasks. PR #8 adds an atomic `plan.completed` event. | A separate planning inbox with claim state, wake deduplication, and replay after restart. |
| Timers | Task due times and periodic reports persist. Neither creates a planning run. | Store goal follow-ups separately. A due occurrence inserts one inbox item and advances the schedule in one transaction. |
| Memory | Project, task, dispatch, and event records persist. The planner does not load outcomes from earlier rounds. | Supply bounded goal context with owner instructions, open work, and references to verified outcomes. Start new runs from those records. |
| Permissions | Per-task and per-plan approval, policy version checks, and budget reservations. | A revocable goal-level mandate with explicit scope and expiry. Decisions that require the owner persist and re-enter the inbox on reply. |
| Outbox | Reports and audit events are stored. There is no delivery dispatcher or delivery acknowledgment. | A durable outbox with retryable delivery to the first configured channel. Coalesce routine updates and surface decisions individually. |

## Historical delivery order

| Stage | Deliverable | Acceptance |
| --- | --- | --- |
| P6a · Goal and wake queue | Persist a goal, its project and success criteria. Route an explicit start event and verified plan completion to the same durable planning inbox. | Concurrent workers cannot claim the same wake. Replayed completion and restart do not create duplicate proposals. A wake can produce a proposal without granting execution rights. |
| P6b · Outcome-driven planning and evidence | Let the planner read verified evidence by reference. Add one independently controlled engineering check alongside the existing known-hash artifact check. | On a real repository, successful and failed verification both produce retained outcomes. The next planner run can explain its proposal using the actual outcome. Use an operator-defined check and retain its exit status, output and revision. |
| P7 · Bounded delegation | Reuse approval and reservations for a time-limited, project-scoped mandate. Add persisted owner decisions, a follow-up timer, and a completion condition. | An authorized next step can run without another approval. Out-of-scope work waits while independent authorized work proceeds. Revocation and budget exhaustion stop new dispatches. Restart between two real cycles without duplicating work. |
| P8 · Delivery and sustained use | Add one delivery channel and its durable outbox, a daily digest and visible decision requests. | Retry a failed delivery without duplicating a delivered message where the channel supports idempotency. Run the single-project pilot for seven days and record outcome, intervention, duplicate-run and notification counts. |

### Historical planning inbox contract for P6a

- Start with one project, one goal, and a single active planning claim per goal. Keep planning claims separate from execution leases and approval decisions.
- Use the goal ID and stable trigger identity as the deduplication key. Verified completion uses its event sequence. A scheduled occurrence uses its timer ID and scheduled time.
- Persist a proposed plan and acknowledge its wake atomically. Planning retries can repeat a model request if the process exits before commit. Persisted proposals are idempotent. The execution worker still requires approval and budget.
- Each run leaves references to its wake, proposals, evidence and decisions. Pause, completed goals, approval waits and unresolved external effects have explicit states. A process restart never assumes a prior external action was harmless to repeat.

Use Perpetua itself as the pilot. Delegate an improvement to the install-and-start workflow within a bounded workspace. The first round produces a testable change. After restart, the next round uses the result to select the next improvement or close the goal. Record the reason for each decision and show where owner intervention was needed.

Paperclip is a reference for wake queues, issue continuation and approval wakeups. The pilot uses Perpetua's existing SQLite store and adapters. Broad connectors, multi-agent orchestration, and background memory curation (dreaming) follow evidence from the single-project pilot.

## Current pilot walkthroughs

### Exercising the manual goal queue

The operator can claim a wake through the CLI. Start with an existing project. The goal title is the `goal` field of every submitted task, and the project ID is its `projectId`.

```sh
perpetual goal-start install project "Improve installation" "A clean checkout can build and start"
perpetual goal-wake-claim 60
perpetual goal-wake-submit WAKE_ID CLAIM_TOKEN plan.json
perpetual show-plan goal-planner WAKE_ID
perpetual authorize-plan goal-planner WAKE_ID 1800
```

A claim leases the wake for the specified time. An expired claim can be replaced by another process, and its old token cannot commit a proposal. Pausing a project releases its unfinished planning claims. Resuming the project makes those wakes claimable again. A successfully submitted plan and its wake acknowledgment commit together. Replaying the same submission returns the same task IDs. Completing the approved plan enqueues the next wake in the same transaction as the verification event.

The manual queue accepts structured proposals and requires explicit approval. The following sections describe the separate automatic planning, engineering check, and mandate options.

### Automatic planning with a bounded catalog

Set `PERPETUAL_PLANNING_CATALOG` to an operator-maintained JSON file and configure the existing planner URL and model. Start the daemon with that environment. The file maps a goal ID to an ordered list of rounds. Each round is an array of the artifact specifications already accepted by the planner. Use distinct task IDs and evidence paths for successive rounds.

The daemon automatically claims eligible wakes and proposes a plan. It passes the previous verified plan completion record to the model, together with the goal and the operator's artifact boundaries. New completion records include the final plan members' task IDs, paths, and verified SHA-256 hashes. Without a covering goal mandate each plan remains proposed until explicitly approved. See standing authorization below. Wakes without a configured round remain available for manual handling. After three recorded planning failures, the daemon leaves the wake for manual handling. A crashed worker releases its wake by lease expiry.

### Independent Git patch check

Set `PERPETUAL_GIT_CHECK_PROJECTS` to a JSON array of project IDs on the trusted worker host. Both the daemon and `run-once` apply the check to those repository workspaces. A matching artifact is followed by an independent `git diff --check` against the workspace HEAD at the time of the check. An unavailable or unsuccessful check blocks completion. The dispatch audit records status, exit code and bounded output. An accepted completion carries the final task's check status and checked revision into subsequent planning.

This verifies tracked patch whitespace and conflict markers. It does not exercise a project's test suite, check untracked source files, or establish execution isolation. A failed check is visible for review and does not emit a successful completion wake.

### Closing a goal

Run `perpetual goal-close ID REASON` to end a goal. Closure is recorded in the audit log and exposed by `perpetual report`. It invalidates uncommitted planning claims, cancels queued work for that goal, and requests cancellation of its active dispatches. Work already completed and usage records are retained. Other goals and standalone tasks in the same project continue. Start a new goal ID to resume work with a new scope.

### Scheduled report delivery

Configure `PERPETUAL_REPORT_WEBHOOK_URL` on the daemon host to send scheduled portfolio reports to an HTTPS receiver. Loopback HTTP is supported for local receivers. If needed, set `PERPETUAL_REPORT_WEBHOOK_TOKEN` for bearer authentication. Set a cadence with `perpetual report-interval SECONDS`.

Each generated report is queued in the same database transaction as its audit event. The dispatcher retries on failure or lease expiry, with a maximum of five attempts. Retries use the same `Idempotency-Key` header. Configure the receiver to deduplicate on that key. The report command shows pending, delivered, and exhausted counts. This slice delivers portfolio reports. Owner decision routing and quiet-hour policy remain separate.

### Standing authorization for a goal

On a trusted host, `perpetual goal-grant ID ADAPTER RESERVATION_LIMIT TTL_SECONDS` authorizes future automatic plans for one goal. The entire plan must use the named adapter, fit within the cumulative reservation ceiling for that grant, and be due before it expires. The normal project and portfolio checks still apply when work is claimed. A plan outside the mandate remains proposed for a decision. Manual submissions still require explicit approval.

`perpetual goal-revoke ID` invalidates the grant and prevents new claims under it. Workers check the mandate while running and again at settlement. Regranting replaces the previous grant. Its ceiling counts reserved units allocated to plans. It is not a guarantee of actual provider billing.

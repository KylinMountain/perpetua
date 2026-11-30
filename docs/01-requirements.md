# Product requirements

These requirements follow the [product goal](00-vision.md#product-goal). At handoff, the owner supplies goals, priorities, authority, and limits. Perpetua owns day-to-day planning, dispatch, follow-up, and reporting. The owner can make a strategic decision without becoming the coordinator for routine work. The [acceptance scenarios](acceptance-criteria.md) define the evidence needed to establish this behavior.

| Capability | Required behavior |
| --- | --- |
| Project stewardship | Keep a durable project brief, open goals, unresolved dependencies, recent verified changes, and the next review condition. Reconsider a goal on a meaningful event or when its review is due. |
| Portfolio | Allocate planning, execution, and spend across projects according to owner priorities, urgency, expected contribution, dependencies, and available capacity. Bound starvation for eligible work. An approval wait affects only dependent work. Shared budget, dependency, and workspace limits still apply. |
| Goal lifecycle | Record an outcome, baseline, acceptance criteria, and review cadence or deadline. Track verified progress against the goal. Pause, resume, or close explicitly and distinguish achieved, withdrawn, and superseded goals. |
| Autonomous planning | Use current project observations, prior outcomes, remaining goal gaps, and alternatives to select the next useful step. Record the expected contribution, acceptance evidence, cost, prerequisites, and decision boundary. Permit a reasoned wait without creating a task. |
| Goal-gap evaluation and stall detection | Independently check an artifact, test, metric, or review against its declared criteria. Measure goal progress separately. Detect repeated failures, stale evidence, and elapsed review windows without progress. Change approach, defer, or escalate with evidence and cap repeated attempts. |
| Decision delegation | Permit bounded, reversible work under an active mandate without another owner reply. Ask for a decision when an action exceeds the mandate or would change strategy, risk, or commitments. Prioritize and deduplicate requests and recheck a reply against current facts and authority. |
| Resource and attention budgets | Bound model spend, execution time, concurrency, and retries. Account conservatively for unresolved usage. Apply an owner-set cadence and interruption budget for decisions and reports, with narrow, explicit urgent exceptions. |
| Project memory | Carry forward dated, attributable facts, decisions, verified evidence, and failed approaches across sessions and adapters. Read only the context relevant and authorized for the current goal. |
| Executive reporting | Surface evidence-backed goal changes, stalled or deferred work, cost and capacity, the next useful actions, and open decisions. Include explicit no-progress reasons when appropriate. Deliver through a configured channel and keep a durable record. |
| Continuity and control | Keep project responsibility through client exit, daemon restart, and adapter replacement. Expose state and audit evidence and let the owner pause, cancel, or revoke. Reconcile ambiguous effects before retry. |

## Scenarios

- **Engineering and publishing.** The owner delegates a repository usability goal and a newsletter goal. Perpetua finds a failed clean-install check, proposes a scoped improvement, and runs the approved verifier. Preparing a draft can proceed under its mandate. Sending it waits for owner approval while repository work continues.
- **Research without busywork.** New source evidence causes a research goal to be reassessed. If available evidence would only repeat a prior result, Perpetua records why and waits for a named source or next review date.
- **Owner away.** During several scheduled reviews without a reply, authorized work continues. An unresolved decision stays visible, and a digest explains outcomes and remaining gaps without demanding routine dispatch decisions.

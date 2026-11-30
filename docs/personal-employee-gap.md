# Personal AI employee gap audit

The reviewed baseline is Perpetua's P0–P5 implementation at `238ed85`. The product target is one owner delegating a durable project goal and receiving evidence and decisions instead of scheduling each batch of work.

| Capability | Perpetua baseline and evidence | Paperclip reference |
| --- | --- | --- |
| Goals and work | Projects, a goal string on each task, explicit plan membership, task dependencies, and retries. The planner requires the owner to supply artifact IDs, paths, expected hashes, adapters, and reservations. There is no durable goal lifecycle or assignment inbox for an agent. | Goals, projects, issues, assignment, atomic checkout, and agent inbox. |
| Wakeups and continuation | The daemon polls the approved task queue. Due times schedule individual tasks, and a separate timer writes summaries to the event log. The DSH bridge accepts explicit submissions. There is no completion-to-planner consumer, routine schedule, or approval-triggered wakeup. | Durable heartbeat wakeups, scheduled and event-driven routines, and issue continuations. |
| Execution and recovery | Leases, policy checks, cancellation, and reconciliation of ambiguous runs are covered by repository tests. DSH and Claude ran against loopback provider fixtures. Claude ACP also completed a fixture turn. Live Codex ACP is unverified, and the current ACP client creates a new session for each dispatch. | Adapter dispatch and resumable session state keyed by agent and task. |
| Evidence | Completion requires a freshly written workspace file matching its approved path and expected SHA-256. This supports deterministic artifacts. It does not establish that code meets acceptance criteria or that a test suite passed. | Issue documents, work products, and review workflows provide collaboration and handoff records. |
| Authority and budgets | Explicit task or plan approval, project pause, project and portfolio reservations, and manual receipt reconciliation. No standing goal authorization or automatic provider usage reconciliation. | Board approvals, layered budget policies, and cost attribution. |
| Owner experience | A bilingual read-only dashboard and CLI. The periodic summary remains in the event store. There is no proactive delivery, conversational decision inbox, or integrated PR review. | Issue conversations, work review, and an approvals UI. |

References: [Paperclip concepts](https://github.com/paperclipai/paperclip/blob/master/docs/start/core-concepts.md), [heartbeat protocol](https://github.com/paperclipai/paperclip/blob/master/docs/guides/agent-developer/heartbeat-protocol.md), and [routines](https://github.com/paperclipai/paperclip/blob/master/skills/paperclip/references/routines.md).

## Single-project acceptance

1. Record one durable goal and its owner-approved scope, budget, and acceptance criteria.
2. Wake planning from an explicit project change or from verified work. Read previous results by reference and deduplicate each wake. Propose the next step with the reason and candidate evidence.
3. Evaluate authorization and budget before dispatch. Keep work that needs an owner decision visible and allow remaining authorized work to continue.
4. Run an approved software task and independently verify an operator-controlled test or review result. Publish the evidence and use it to decide the next step.
5. Repeat across two cycles in a real repository, with a restart between cycles. Verify no duplicate work, a visible human decision when needed, and a clear completion condition for the goal.

The first implementation step emits a durable `plan.completed` event in the same transaction that records the last verified task. It carries the plan source, event ID, project ID, and the last task and dispatch IDs. Retries are counted through current plan membership. Historical completed plans are not replayed. A planner consumer, standing authorization, and independent engineering acceptance are still required.

# Governance

The governance kernel turns proposals into auditable decisions using persisted inputs, policy, and time. The model may rank options and explain evidence. It cannot issue authority, set its own budgets, or mark its own work verified.

## Decision delegation

| Decision | Default authority |
| --- | --- |
| Set or materially change a goal, its success criteria, or portfolio priorities | Human Owner |
| Choose among reversible actions within a delegated goal, workspace, operations, risk, and cost limits | Perpetua under an active mandate |
| Publish externally, spend outside limits, expand access, or make material or irreversible commitments | Human Owner unless expressly covered by an applicable policy and grant |
| Wait, choose another eligible goal, or reopen an assessment after new evidence | Perpetua within the existing mandate and project state |

A proposal describes the action, target, expected effect, evidence requirement, resource estimate, and scope. Match it against the current grant, policy version, expiry, and any action-specific approval. Deny unauthorized operations and preserve the reason. Recheck authority before launch and while active, and fence stale results at settlement. Revocation prevents new actions and requests cancellation within its scope. Reconcile effects already initiated.

A durable decision request identifies the exact proposal, alternatives, recommendation, expiry, and dependency affected. Silence grants no permission. Continue independently admissible work, and reconsider the request on new evidence, scope changes, expiry, or reply. A reply is valid only for its bound proposal and active policy.

## Portfolio resource and attention limits

The kernel classifies candidates as eligible, decision required, or denied. The portfolio ranks eligible work by owner priority, time sensitivity, expected contribution, and waiting time. It allocates review and execution capacity and records selection and deferral reasons. The kernel rechecks authority, dependencies, conflicts, and hard limits at admission. Decision requests remain visible within the attention policy while unrelated eligible work proceeds.

Reserve scarce resources before launch and settle recorded usage afterward. Count unresolved effects conservatively and distinguish billed, estimated, reserved, and unknown usage. Enforce project and portfolio caps, concurrency, timeout, and retry limits. Use conservative estimates or defer when a provider quota cannot be established. A shared cap can constrain several projects even when none is waiting for approval.

Treat owner attention as scarce. Deduplicate requests about the same decision, batch routine decisions and progress into the owner's digest, respect quiet hours and an interruption allowance, and reserve immediate delivery for explicit urgent classes. When the allowance is exhausted, leave decisions queued and visible. Attention policy never replaces an action's approval.

## Outcome evidence and trust

Define checkable evidence before dispatch. Verify it independently of the executing agent where feasible, against a known input or revision and a recorded verifier. Evaluate the goal gap separately. A verified artifact proves only what the verifier establishes. Record failures, unknowns, and results that make no goal contribution so they can inform the next assessment. Keep proposal, policy, grant, decision, reservation, dispatch, and outcome references in the audit trail.

A workspace path scopes work in the trusted-host model. Isolation and control of network, credentials, and tools depend on the actual adapter and environment. A prompt cannot enforce these boundaries.

The current grant binds the durable goal and project policy to one adapter, an expiry, and a cumulative allocation ceiling for automatic catalog plans. It does not encode a general action or risk policy or cap actual provider billing. Explicit task and plan approvals remain available. See the [pilot instructions](always-on-delivery-plan.md) and [evidence audit](personal-employee-gap.md).

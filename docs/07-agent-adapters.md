# Agent adapters

Perpetua keeps goal, policy, budget, and evidence state in the daemon. It uses DSH as a first-class execution and ingress integration and supports multiple execution backends. Switching adapters preserves project history by reference to durable records and verified artifacts.

| Route | Current implementation and validation boundary |
| --- | --- |
| DSH Native | Headless adapter and Cordis proposal/status bridge. Repository integration tests exercise DSH against a loopback provider and can load the pinned Super Agent Bundle alongside the bridge. Native Ticket handoff and live provider operation remain open. |
| Codex and Claude Code | Configured noninteractive CLI adapters. Claude Code has loopback provider coverage. Real Codex model execution and recovery remain unverified. |
| ACP | Generic ACP and separate Codex and Claude variants use the TypeScript SDK over stdio. Each dispatch creates a new session. Permission requests are cancelled. Local fixtures and a DSH loopback run exercise parts of the protocol. |
| Fake | Deterministic artifact generation for policy, scheduling, and evidence tests. |

The current [contract](../src/model.ts) is `execute(task, dispatch, signal, recordSession)`. The [implementations](../src/adapter.ts) return a status and recorded usage or an unknown result, and record a session reference where available. The runner owns evidence verification and settlement. An unknown outcome requires reconciliation before a retry, including across adapters.

Extend capability reporting only when the use case requires it. Observe, resume, cancellation guarantees, cost observability, and automated external reconciliation depend on the backend. Persist the task, constraints, evidence references, and relevant memory so continuation does not require resuming a provider session. Adapters cannot create approval or widen scope. Operator-selected process permissions determine isolation. See [DSH configuration](p2-dsh.md) and [execution backend setup](p3-adapters.md).

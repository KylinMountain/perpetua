# Perpetua business packages

Perpetua is a modular monolith: one repository, one application, one deployment and one SQLite database. Do not fork messaging, receipt reconciliation, task states or execution-attempt states per business. Packaging does not introduce billing, licensing gates, or trials.

| Internal workspace | Owns | Public entrypoint |
| --- | --- | --- |
| `@perpetua/editorial` | Source intake, writing, review, revision, WeChat draft-box integration and publication diagnostics | `src/business/editorial/index.ts` |
| `@perpetua/lab` | Ideas, research, research reports and prototype requests | `src/business/lab/index.ts` |
| `@perpetua/engineering` | Repository/worktree delivery, changes, evidence, acceptance and patrol | `src/business/engineering/index.ts` |

The app and its integration adapters import the public entrypoints. Business packages cannot import one another, and app code cannot import their internals. A source-level test checks those rules and prevents a reverse dependency from the shared execution, budget, workspace and messaging protocols. Production still compiles all three packages in one TypeScript build; installation does not resolve private workspace packages at runtime.

`src/core` retains host assembly, messages, dispatch, receipts, attempts, budgets and common runtime ports. Prototype submission is wired by the host; shared SQLite handoff readers connect versioned Lab and engineering evidence to editorial without importing other packages' workers. Existing cross-domain transactions and historical migrations stay intact. No SQLite table, API route, draft authorization or deployment topology changes in this split. Independently enabling modules is not part of this change.

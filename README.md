<img src="docs/assets/perpetua-mark.png" alt="Perpetua wave mark" width="76" height="76" />

# Perpetua

Perpetua is a personal AI employee for keeping several projects moving when the owner's attention shifts. The Human Owner sets strategy, goals and limits, and makes key decisions. Perpetua is responsible for noticing what needs work, choosing a useful next step, delegating execution, checking the outcome, and reporting what changed. Authorized work should continue between owner interactions. An approval request should hold only the work that depends on it.

The [product goal](docs/00-vision.md#product-goal) states what it means for Perpetua to take ongoing responsibility for those projects. The [product acceptance](docs/acceptance-criteria.md#portfolio-handoff) tests that outcome from the owner's perspective.

## Getting started

The current build offers a bounded goal pilot with operator-supplied planning rounds, revocable mandates, governed execution, evidence checks, shared budgets, and scheduled webhook reports. See the [implementation evidence and gaps](docs/personal-employee-gap.md) for verified behavior and open work.

Use Node.js 24 or later and pnpm 11.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start --help
```

The product is named Perpetua. The installed command and environment prefix remain `perpetual` and `PERPETUAL_`.

- Run a local fixture in the [runtime walkthrough](docs/p1-core.md). The [bounded goal pilot](docs/always-on-delivery-plan.md) shows how to configure the existing planning, mandate, verification, and delivery paths.
- Configure [model planning and DSH](docs/p2-dsh.md) or [Codex, Claude Code, and ACP](docs/p3-adapters.md). Perpetua is DSH Native and keeps project state independent of the execution backend.
- Operate [portfolio budgets and usage receipts](docs/p4-portfolio.md) and set up [web, desktop, or remote access](docs/p5-desktop.md).

## Design

- [Vision](docs/00-vision.md) and [product requirements](docs/01-requirements.md)
- [Architecture](docs/03-architecture.md) and [domain model](docs/04-domain-model.md)
- [Governance](docs/05-governance.md), [runtime](docs/06-runtime.md), and [agent adapters](docs/07-agent-adapters.md)
- [Roadmap](docs/08-roadmap.md), [acceptance](docs/acceptance-criteria.md), and [implementation evidence](docs/personal-employee-gap.md)
- [Reference research](docs/02-reference-research.md), [stack decision](docs/adr/001-stack.md), and [license review](docs/09-license-review.md)

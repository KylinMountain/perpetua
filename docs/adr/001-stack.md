# ADR-001 — TypeScript First, Daemon First

**Status:** Accepted. The [P0 experiment](../research/dsh-integration.md) is historical evidence. The [current architecture](../03-architecture.md) defines product responsibilities.

Use TypeScript, Node.js 24, and pnpm for the governing daemon and adapters. Use local SQLite WAL for transactional state and audit. Keep DSH Native integration at the ingress and execution boundaries. Keep the daemon independent of the DSH runtime, provider, and user interface. The steady-state daemon runs as a supervised OS service or independent process.

This stack fits an I/O and state-driven workload and lets the project integrate with the existing TypeScript DSH tools. The current dashboard is served by the daemon and the Tauri 2 Rust shell opens it. The initial shared React UI proposal is superseded by this arrangement. Introduce native supervision, isolation, or packaging code when a concrete requirement merits it.

See [desktop and service setup](../p5-desktop.md) for platform verification limits. Native installs and upgrades on macOS and Windows, and any stronger process isolation, require their own evidence.

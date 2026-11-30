# ADR-001：TypeScript First, Daemon First

状态：已采纳。Node 24、SQLite WAL、独立 daemon 和 DSH 接入边界已通过 [P0 集成实验](../research/dsh-integration.md)。

TypeScript / Node.js / pnpm workspace 为核心；SQLite WAL 为本地存储；React 为共享 UI；Tauri 2 + Rust 为未来桌面壳。Rust supervisor/sandbox 按实际需求引入，不提前重写业务层。

原因：DSH 集成与 Paperclip 候选复用效率；业务主要为 I/O 与状态治理。代价：Node 进程打包、原生依赖、跨平台升级需验证。Daemon 独立于 Tauri sidecar 生命周期，采用 OS 服务或独立进程管理；关闭窗口不停止工作。

待验证：DSH Bundle API、Node 打包、SQLite 驱动、macOS/Windows/Linux 服务生命周期、IPC 鉴权。

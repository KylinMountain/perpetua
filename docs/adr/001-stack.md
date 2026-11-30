# ADR-001：TypeScript First, Daemon First

状态：已采纳。TypeScript daemon、SQLite WAL 与 DSH headless 集成已通过本地实验。

TypeScript / Node.js / pnpm workspace 为核心；SQLite WAL 为本地存储；浏览器面板首版由 daemon 提供 HTML；Tauri 2 + Rust 复用同一面板。Rust supervisor/sandbox 按实际需求引入，不提前重写业务层。

原因：DSH 集成与 Paperclip 候选复用效率；业务主要为 I/O 与状态治理。代价：Node 进程打包、原生依赖、跨平台升级需验证。Daemon 独立于 Tauri sidecar 生命周期，采用 OS 服务或独立进程管理；关闭窗口不停止工作。

已验证：Node CLI 打包、SQLite 驱动、浏览器端回环状态 API。待验证：DSH Bundle API、各平台原生窗口与服务安装、正式 provider 运行及必要的 IPC 扩展。

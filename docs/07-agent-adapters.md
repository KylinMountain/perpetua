# 07 Agent / Workspace Adapters
```ts
interface Adapter {
  capabilities(): Promise<Capabilities>;
  health(): Promise<Health>;
  start(request: DispatchRequest): Promise<ExecutionRef>;
  observe(ref: ExecutionRef, cursor?: string): AsyncIterable<ExecutionEvent>;
  cancel(ref: ExecutionRef): Promise<CancelResult>;
  reconcile(ref: ExecutionRef): Promise<ReconcileResult>;
}
```
DispatchRequest 含 dispatchId/attempt、incarnation/nodeIdentityVersion/epoch、placement/node/capabilityVersion、workspace/environmentRef、目标、任务、冻结标准、mandate、资源上界、deadline、credentialRef、artifact scope。Event 有 sequence/type/time/sessionRef/usage/evidence/exitReason；重复 start 返回原 ref 或 unknown；cancel requested/confirmed/unknown；reconcile 返回可核验证据。能力声明含 OS/arch、版本、resume/cancel、usage provenance、隔离/网络/凭据、外部幂等、artifact retrieval；缺必要能力不派发。
FakeAdapter/LocalNode 优先；DSH native bridge 接入但不写权威 DB；Codex/Claude 同契约，实际 SDK/CLI/配额与许可证须实验。禁止无界 shell 执行生产/外部动作。独立验证与 Worker 隔离。
Workspace 以 project/dispatch scope、canonical root、base revision、environment version、write policy、artifact/cleanup policy 建立；并行写用独立 worktree/container，共享 canonical resource 加锁；合并前重查 base/test。禁止暴露整个 home、跨项目凭据或任意路径；符号链接/路径逃逸防护；失败保留现场，只清理授权临时资源。远端 artifact 内容寻址回传，hash/size/provenance/secret 检查不等于独立质量验收。OS 隔离强度按实测，不声明等价。
Integration Registry 公共生命周期见 03。Node 协议见 23；插件、桌面壳、远端能力依阶段交付。

本机只读工作区已实现按 Git 快照准入。macOS 上启用 `PERPETUA_WORKSPACE_ROOT` 后，系统只接受该目录内项目登记的本地仓库。Owner 授权固定提交、相对路径和文件 SHA-256，领取和启动时重查授权及预算。隔离进程运行固定的 Git 读取命令，禁止向工作区写入、联网或启动子进程。文件内容只写入本机受管产物，验收再核对路径、内容及摘要。Owner 可在单独的 Codex 文本请求中授权传送已验收的文本快照。Claude 接入、可写工作区与工具隔离仍需另行验收。

macOS 可通过 `PERPETUA_CODEX_BIN` 注册本机已登录的 Codex CLI。Owner 提交单次文本授权后，内核按项目和组合预算预留一单位，并通过 App Server 的 `account/rateLimits/read` 检查账户默认额度窗口。CLI 在空临时目录运行，使用临时会话、空 MCP 配置和只读模式，关闭 shell、hooks、插件及搜索。`thread.started`、`turn.started`、`turn.completed` 和 token 用量组成回执，独立验收绑定操作 ID 并核对有效输出摘要。到期、暂停或撤销节点授权时中止正在运行的客户端，结果不确定时保留待核对预算。共享额度规则见 11，实际账单仍需独立核对。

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

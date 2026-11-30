# 09 Agent 执行接口与安全
## Adapter contract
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
DispatchRequest: dispatchId、attempt、leaseEpoch、workspace、目标与任务、冻结验收、授权摘要、资源上限、凭据引用、deadline。事件包含 sequence、类型、时间、sessionRef、用量、证据、结束原因；重复或迟到事件可去重。能力声明包含 resumable、cancelable、usageObservable、isolationLevel、supportedActions。未知明确表示 unknown。
## 接入
首个 Fake Adapter 支持确定性成功、失败、阻塞、延迟、重复事件、崩溃及无法核对。DSH 为首个真实适配目标；Codex、Claude 后续接入同一契约。DSH 插件仅提供 native 入口、session 集成与代理交互，不拥有权威项目状态。实际 SDK 兼容、CLI 参数和限制在独立实验验证，不在本规范假定。
## 安全
最小权限工作空间、凭据按作用域传递、默认不向模型显示秘密；进程环境白名单，结构化参数避免 shell 注入。普通本地 cwd 并非沙箱，若 Adapter 无法提供所需隔离或阻断越权副作用，禁止派发对应高风险任务；首版真实任务限定受控测试仓库和无敏感凭据环境。所有外部发布和不可逆动作须由受控工具经过独立命令门禁，否则不得宣称确定性治理。终止进程树并核对残留任务；日志脱敏。

## v2：工作空间及 Agent 生命周期契约
Workspace 记录 projectId、canonical root、base revision、isolationProfile、write policy、artifact store 与 cleanup policy。并行写操作默认独立 worktree/容器；共享资源按 canonical ID 加锁，合并前重新检查 base revision 和测试证据。保留失败现场及 diff，清理仅限已授权临时资源；禁止清理未跟踪的用户文件。
Adapter 不等于 Employee。AgentProfile 表示技能、模型与工具能力；Session 可以属于认知轮次或执行尝试。扩展能力声明：sandbox enforcement、network policy、credential isolation、session resume、usage provenance、external idempotency、artifact retrieval。缺少必要能力时 Broker 不派发。start 接受稳定 dispatchId 和 attempt，重复 start 必须返回原引用或明确 unknown；observe 按序列幂等，cancel 返回 requested/confirmed/unknown，reconcile 返回可验证外部状态。凭据由受控进程传入，禁止写入 prompt/日志。实际 DSH/Codex/Claude CLI/SDK 兼容性以实验为准。
Remote worker、插件和桌面安装为后续扩展：协议版本、相互认证、撤销、租约、能力声明、签名包、迁移回滚；不得引入绕过本地治理的新入口。

## v4：执行节点能力
DispatchRequest 增加 nodeId、placementId、capabilityVersion、environmentRef、artifact upload scope；Agent Adapter 在节点执行环境中运行，仍由统一 Reference Monitor 约束。能力按实测工具版本、OS/架构、沙箱、网络、模型账户和凭据范围匹配，不能仅信任节点标签。项目路径通过 workspace 映射，拒绝任意远端路径；产物通过 hash 校验回传，限制大小、文件类型及秘密泄露。平台特定 CLI/容器能力须测试，不假定 macOS 与 Linux 相同。

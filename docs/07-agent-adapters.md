# Adapter 协议草案

能力：discover、health、start、observe、cancel、reconcile；可选 resume。输入包含 dispatchId、workspace、mandate、任务、验收标准与资源上限。输出为带序号的结构化事件、sessionRef、产物引用、usage、终态。

能力声明区分可恢复、可取消、usage 可观测及隔离级别。未知成本或状态明确表示 unknown。Adapter 不自行批准权限或扩大工作范围。

DSH 优先；Codex、Claude Code、ACP 后续。先以 fake adapter 验证契约，再接真实 CLI。

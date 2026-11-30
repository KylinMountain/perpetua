# 02 系统架构
## 逻辑职责
```mermaid
flowchart TD
 O[Owner / Desktop / Web / CLI] <--> C[Control API]
 C <--> G[Governance Kernel]
 C <--> S[Stewardship]
 S --> G
 G --> R[Always-on Runtime]
 R --> A[Agent Adapters]
 A --> W[Project Workspaces]
 R --> V[Independent Verification]
 V --> S
 S <--> M[Project Memory]
 G <--> D[(Durable Store)]
 R <--> D
 M <--> D
```
Stewardship 承担 Portfolio 管理、目标差距识别、主动规划、项目健康判断与汇报；其 Agent 可提出建议，不直接授权。Governance Kernel 是唯一可信写入和执行裁决边界，管理授权、预算、审批、验收规则与审计。Runtime 是持久事件、调度、执行、恢复和报告投递。Memory 提供有来源的上下文与经验，不提供权限。Verification 独立核验产物，隔离执行者自述与验收结果。Adapter 封装 DSH、Codex、Claude 等运行环境。UI 只经 Control API 交互。
## 技术落地
采用 TypeScript/Node.js、pnpm workspace、SQLite WAL，首版单机模块化单体。DSH 原生入口与通用执行协议并存；不将核心生命周期绑定到任意 Agent。React 供 Web 与未来桌面端共享；Tauri/Rust 作为后续系统壳与按需系统能力。具体 SDK、SQLite 驱动与打包版本通过独立实验固定。
```text
apps/{daemon,cli,web,desktop}
packages/{domain,stewardship,governance,runtime,storage,memory,verification,protocol}
packages/adapters/{fake,dsh,codex,claude}
tests/{contract,scenario,fault}
```
依赖方向：domain 不依赖 I/O；governance 与 stewardship 依赖 domain 和 ports；runtime 协调 ports；storage/adapters 实现 ports；daemon 负责装配。模块不等于服务。
## 不变量
所有副作用必须绑定可审计的授权与执行尝试；所有权威状态通过命令事务变更；外部 IO 不放在数据库事务内；会话、通知和 UI 不是事实来源；进程恢复后从持久状态重建工作。关闭 UI 不停止 daemon。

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

## v2：逻辑架构补全（本节优先于前述简图）
```mermaid
flowchart TD
 O[Owner] <--> X[Communication / Decision Center / Reports]
 X <--> G[Governance Command Bus]
 X --> I[Durable Inbox]
 S[Source Registry / Observers] --> I
 I --> R[Runtime Scheduler / Session Manager]
 R --> E[Employee Cognitive Loop]
 E <--> M[Memory / Commitment Registry]
 E --> G
 G <--> B[Resource Broker]
 G --> Q[Durable Dispatch]
 Q --> A[Agent Adapters / Reference Monitor]
 A --> W[Isolated Workspace / External Systems]
 A --> V[Independent Verification]
 V --> G
 G --> I
 G --> X
```
Employee Core 拥有持久责任、认知周期、Goal Engine、Portfolio Planner；Governance 拥有所有权威变更、授权、审批、风险、资源、成果裁决；Runtime 拥有事件传递、定时、执行租约、Session 和恢复。Observation 只提交事实；Memory 只提供上下文；Reference Monitor 位于副作用实际发生处，而非仅在 planner 外层。Control API 是 UI 与自然语言渠道唯一写入入口。Resource Broker 与 Governance 同事务维护资源预留；Verifier 不共享 Worker 写权限。单机模块化单体仍为默认，模块名非微服务承诺。
设计依赖外部源码证据见 02-reference-research.md；不得为兼容 Perpetua 当前实现改变上述边界。

## v3：组织职能与业务反馈（扩展 v2）
Employee Core 增加 Organization/Role Registry、跨职能工作协调、Operations Planner 与 Business Review；Observation 扩展 Metric/Channel Connector；Memory 保存内容、活动、实验和用户反馈；Governance 增加发布、账号、推广支出、数据隐私与实验风险裁决。Analytics 负责可重复计算和数据质量，模型只辅助解释与提出假设。Experiment 使用现有 Task/Dispatch/Outcome 及证据管道，不另建绕过治理的执行系统。
```mermaid
flowchart LR
 C[Chief of Staff / Employee] --> P[Product / Research]
 C --> E[Engineering / QA]
 C --> O[Operations]
 P --> E
 E --> O
 O --> G[Governance / Action Broker]
 G --> H[Channels / Product]
 H --> S[Metric Sources / Feedback]
 S --> A[Analytics / Experiment Review]
 A --> C
 A --> P
```
Department 是职责分组，Role 是能力与责任约束；按需调度 Agent，不为每个部门维持常驻进程。所有经营行为共享同一治理内核与持久 Runtime。详细设计见 19-organization.md、20-operations.md、21-analytics-experiment.md。

## v4：Control Plane / Execution Plane
```mermaid
flowchart TD
 O[Owner] --> C[Control API / Employee Core]
 C --> G[Governance / Resource Broker]
 G --> R[Node Registry / Scheduler / Dispatch]
 R <--> L[Local Node]
 R <--> N[Remote Node Agents]
 L --> W[Isolated Workspaces / Adapters]
 N --> W2[Isolated Workspaces / Adapters]
 L --> T[Artifact / Evidence Store]
 N --> T
 G --> D[(Authoritative SQLite)]
```
Control Plane 唯一持有权威责任、策略、预算、调度和审计状态；Execution Plane 提供本地或远端受约束的执行能力。首版同机部署，通过 LocalNode 实现统一节点契约，不增加分布式数据库；远端 worker 仅经认证 API 领取授权工作和回传结果，不直接写 SQLite。Artifact Store 负责内容寻址产物与证据，远端路径不能作为控制端可直接读取的路径。生产部署目标可仅作为受控外部服务，不强制安装 Node Agent。Mac mini 总部是部署示例，不是强制硬件。详见 22-infrastructure.md 与 23-distributed-execution.md。

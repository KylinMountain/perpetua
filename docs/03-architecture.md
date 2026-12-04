# 03 统一架构

## 当前实现与目标架构

下图及“唯一内核”定义目标架构。当前 Employee daemon 在一个进程中装配通用 Runtime，以及研发、运营、秘书 observer；真实部门调用仍使用专用交付表和 `department_calls` 账本，并未全部进入通用 Task/Dispatch/Reservation。新增的有限工程续轮、稿件审查与资源等待、通知 outbox 延续这一过渡结构。它们的恢复契约、入口和保留缺口见 [25](25-responsibility-loops.md)。不能据本图宣称真实部门工作已统一资源仲裁或具备通用远端隔离。

当前代码位于 `src/core`，工作台为 `web/owner` 下的原生 JavaScript/HTML/CSS，桌面外壳为 Tauri；下文包目录与 React 是设计方向。旧 `perpetua daemon` 与新 `perpetua employee start` 入口仍并存，数据库相互独立。

## 目标拓扑

```mermaid
flowchart TD
 O[Owner UI / Communication] --> C[Control API / Command Bus]
 S[Integration Sources / Observers] --> I[Durable Inbox]
 I --> R[Runtime / Scheduler]
 R --> E[Employee / Stewardship]
 E <--> M[Memory / Evidence]
 E --> C
 C --> G[Governance / Resource Broker]
 G --> D[(Authoritative Store)]
 G --> Q[Dispatch / Outbox]
 Q --> N[Local or Remote Node]
 N --> A[Adapter / Local Reference Monitor]
 A --> W[Workspace / External Action Broker]
 W --> V[Artifact / Independent Verification]
 V --> C
 C --> I
 C --> O
```
## 唯一内核
一个 Responsibility/Goal/Commitment 模型、Cognitive Loop、Plan/Task/Dispatch、治理命令入口、账本、验收及持久调度。研发、运营、分析、基础设施是专业职能/工作模式；Growth Loop 和 Infrastructure Loop 是认知循环的领域模板，不拥有独立 scheduler、任务状态或授权系统。部门不等于运行进程。权威状态由 Command Bus 事务写入；模型、观察、UI、Adapter 只提交证据或提议。

部门内的员工 Agent 具有持久身份、岗位、指令和按范围取用的个人记忆；团队组织成员与收单关系。每次执行另记后端、会话和实际步骤。员工及团队共用上述内核，不各建调度器或授权账本；具体编制、协作与待验收行为见 [26](26-secretary-led-team.md)。

员工个人空间保存身份与记忆的受限视图，项目工作区保存代码、稿件或研究材料，任务会话关联实际员工、工单、工作目录与后端会话。一个员工可参与多个项目，一个项目可有多个员工及任务会话；DSH 的 workspace 分组不替代这些业务归属。已有仓库登记原路径，内容项目与实验室配置稳定材料目录，未立项想法在实验室内按 Idea 保存材料。统一登记、材料留存和未知执行核对已接入秘书、工程、内容与研究流程；目标契约见 [28](28-workspaces-and-sessions.md)，已实现能力、后端历史与真实运行的验收边界见 [27](27-team-implementation.md)。

Control Plane 管理 Employee、责任、目标、授权、预算、调度、节点及审计；Execution Plane 提供隔离工作空间和执行能力。LocalNode 与 RemoteNode 同契约；远端不得写权威 DB。独立 verifier 只读已完成完整性校验的产物，依据冻结标准决定质量验收。Action Broker 在可信边界管理外部副作用，节点 Reference Monitor 负责本地强制隔离。
## 技术与依赖
TypeScript/Node、pnpm workspace、SQLite WAL 单写者、独立 daemon；React UI 后续共享 Web/Desktop，Tauri/Rust 按证据需要。DSH native 入口与通用 Adapter 共存；核心不绑定 Cordis 或单一模型。packages/{domain,stewardship,governance,runtime,storage,memory,verification,protocol,adapters}、apps/{daemon,cli,web,desktop}、tests/{contract,scenario,fault}。domain 无 I/O；治理与经营依赖 ports；runtime 协调；storage/adapters 实现 ports；daemon 装配。专业领域可作为同模块扩展，不强制拆包。
## Integration Registry（统一接入治理）
IntegrationInstance 记录 id、ownerId、kind(agent/source/channel/infra/communication/tool)、driver/version、capabilityVersion、credentialRef、projectGrants、health、configurationDigest、trustProfile。生命周期 configured→enabled↔degraded/paused→revoked。注册、启用、轮换、撤销经 Command Bus；健康/能力声明非授权。协议仍分类：Agent、Observer、Channel、Node、Tool 分别使用其专用端口。配置变更或撤权传播至依赖计划、订阅、租约、审批及凭据；未知副作用核对。密钥不进日志/DB 明文。无需统一所有 API，也不另建插件运行时；M0 定义公共元数据，按阶段增加真实 driver。
外部机制选择记录在 02；实验未完成的方案为候选。

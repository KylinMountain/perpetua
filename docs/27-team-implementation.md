# 27 默认团队、具名交付与实验室的实现记录

更新日期：2026-12-04。本文记录基于 PR #46 设计的实现分支中的代码入口、状态约束和验证边界；[26 的需求](26-secretary-led-team.md) 保留为验收依据。实现前基线为 `beceaeb`，真实供应商运行、浏览器交互和长期业务试点的验收不能由代码与受控测试替代。

## 1 成员、团队与入口

启动时按 Owner 和明确岗位幂等初始化七位成员：秘书；研发工程师、QA；内容编辑、内容审稿人、渠道运营；研究／探索员。研发团队、运营部内容团队、实验室探索团队分别保留自己的默认收单人。旧成员没有明确岗位时保留原档案，不按姓名或部门猜岗；旧姓名、指令、停用状态、项目长期负责人以及已修改的默认收单设置不会被初始化覆盖。因此有历史成员的数据库可以多于七人。[成员与路由](../src/core/employee-team.ts)、[迁移](../src/core/employee-team-schema.ts)

工作台的日常入口是秘书与部门页；点成员姓名打开个人工单。名册、岗位、指令、默认工具、停用和默认收单设置位于“设置 → 团队”，旧 `#/employees` 和个人链接保留。员工表单直接提交 `/v1/engineering/dispatch`，明确提交即派单；原 `/v1/engineering/scope` 继续用于先准备范围、再接受提案的入口。QA 和审稿人的个人页可分别委托 `/v1/engineering/qa`、`/v1/operations/review`。[工作台](../web/owner/app.js)、[HTTP 控制接口](../src/core/control.ts)

成员身份与执行后端分开保存：一次执行记录具体成员、步骤、实际 Codex／Claude Code／DSH 工具和适用版本。团队、岗位及默认收单只决定路由，不改变项目 Responsibility，也不生成项目权限。

## 2 停用、移交与个人记忆

成员有 `active/suspended/retired` 状态和版本。停用后拒绝新的具名派单；长期责任、未完成通用工单、工程与内容工作、探索承诺及在途或未知执行仍保留。尝试离职时发现这些工作，会先停用并返回待处理项，不能直接删掉责任或让未知进程消失。

通用 WorkRequest 的显式移交使用 `/v1/work-requests/transfer`，绑定原请求、责任版本和稳定 `transferId`。原 `requestId`、依赖、目标、期限、权限和预算保持；历史记录保留原人、新人、档案快照、旧任务及原因。只支持已经接受的请求：已排队且未启动的执行可撤销、释放预留后恢复待调度；已接单、运行、未知、待验收或待核销执行须先核对。已消费的结束执行保留，不因换人自动再花一次预算。实验室、工程及内容专用流程若已承接该请求，通用入口拒绝只改一张表的移交，须按对应流程处理。[工单移交](../src/core/work-requests.ts)、[移交历史迁移](../src/core/work-request-assignment-schema.ts)

成员记忆记录来源引用及摘要、适用项目、有效期、可信程度和替代关系。Owner 可在团队设置中写入或撤回；撤回清除当前记忆正文，后续调用重新取回仍有效的记录。项目任务只加载该成员的通用经验和本项目记录，不混入其他私有项目。记忆是参考材料，不能批准执行或发布；历史工单及当次执行快照不被改写。当前没有把所有执行结果自动提炼并写成长期个人经验。[个人记忆](../src/core/employee-memory.ts)、[工程上下文](../src/core/engineering-context.ts)

## 3 具名验收、整体委托与秘书办理

研发工单保存工程师与 QA 身份、人员快照、有效轮次和产物摘要；QA 请求绑定检查入口与受检工作区摘要。原作者不能作为自己的独立 QA。约定检查使用单独的验收上下文并保存测试回执；完整受检文件快照的长期保留和操作系统级只读隔离尚未验收。没有足够检查或仍需 Owner 评审的交付不会仅因 Agent 返回“完成”而获得验收通过。[工程交付](../src/core/engineering-delivery.ts)

内容写作与审稿也保存不同成员、独立上下文与冻结材料包。工程转写稿以原交付及摘要建立稳定关联；重复交接复用原记录。工程重新打开、材料变化或文章取消后，旧审稿与迟到回执不得放行新版。整体进度根据必要依赖汇总，研发完成而稿件未完成时保留部分交付；取消项不计为已交付。[内容执行](../src/core/operations.ts)、[稿件核验](../src/core/content-review.ts)

渠道运营承办现有的选题、获准上传和文章复盘；每次动作另记当次成员、有效个人记忆、实际执行工具与关联汇报。模型选题遵从该员工的后端设置；确定性的数据读取与统计仍使用原工具。新调用前复核成员状态，停用不会由另一个默认成员悄悄接替。旧渠道记录没有执行人证据时继续显示“未记录”。

秘书工具增加具名或团队派单、独立 QA／审稿、续办、退出核对、工程转写稿、取消，以及通用工单移交。审批与评审引用此前实际向 Owner 展示的版本，不能在执行时悄悄改用最新轮次或摘要。Owner 消息及工具执行记录支持稳定标识与重试；后台事件不能冒充 Owner 的新授权。[秘书](../src/core/secretary-agent.ts)、[工具用法](../src/secretary-tool.ts)

## 4 实验室：记录、研究、验证与恢复

`/v1/lab/capture` 只记录原话和来源；同一消息重试复用 `messageId`，不立即研究。`/v1/lab/start` 要求已授权实验室项目、具名研究成员、问题、验收要求、调用与尝试上限、期限、复查时间和停止条件。代码原型另附研发项目、目标、检查和预算，通过真实工程交付桥接执行；不会自动从任意项目借用权限。[探索实现](../src/core/idea-exploration.ts)、[持久记录](../src/core/idea-exploration-schema.ts)

探索复用 Goal、Commitment、WorkRequest、Task、Dispatch 和 Reservation；没有另建探索执行状态机。实验室周预算与并发上限叠加项目及本机资源约束；已知额度阻塞保存等待，启动后的未知结果保留占用并要求核对。研究报告分别记录有来源的事实、推断、未知、反面证据和下一步建议，经独立成员或 Owner 对指定摘要验收后进入决定。

暂存或放弃联动停止相关探索和原型，保留证据、费用与未知执行。新证据、已约定恢复条件或到期复查可触发受限恢复；没有变化时不重复花费。旧授权已到期或失效时，恢复意图只允许重新明确范围，不复用旧预算。转入项目要求 Owner 明确决定和已存在的有效下游项目。工作台详情冻结用户打开的版本与报告摘要，更新后要求重新打开再操作；提供范围、预算、期限、证据和退出核对表单。

## 5 持续推进以验收证据衡量

研发巡检把 Git 提交、未提交文件和会话活动作为活动线索；是否有进展依据当前目标、未兑现承诺与已验收交付判断。已有 `done` 不会永久掩盖下一复查窗口；到窗口仍有目标差距时，保存缺口和下一步有限交付建议，需授权的工作由 Owner 决定。巡检不把活跃会话当作完成，不因等待额度或已有在办工单重复开新目标。[巡检实现](../src/core/engineering.ts)、[巡检测试](../test/engineering.test.mjs)

## 6 当前工作目录、会话与存储

本节核对实现提交 `f5124f2`。员工身份和记忆已经持久化，但默认七名成员不等于七个固定 DSH workspace 或七条长期模型会话。[28](28-workspaces-and-sessions.md) 记录后续目标，不代表以下能力已被补齐。

| 岗位或步骤 | 实际工作目录 | 当前会话行为 |
| --- | --- | --- |
| 秘书 | 数据库父目录下的 `secretary/`，默认 `~/.perpetua/secretary/` | `secretary_sessions` 保存工具、session ID 与轮数；通常续接，换工具、达到轮数上限或部分续接失败时开启新会话。DSH Desktop 可用时显式注册工作区并在其中创建会话。 |
| 工程师 | 已登记项目仓库、关联 worktree 或受管新 worktree；可使用原会话的项目子目录 | 可以新建或续接 Claude／Codex／DSH 会话；`engineering_delivery_attempts` 保存调用前后 session ID、上下文与证据。没有固定工程师个人目录。 |
| 工程 QA | 被核验版本所在的项目目录或 worktree | 默认执行 `node --test`，保存独立 QA 身份、受检版本摘要和检查回执；当前不另开长期 QA 模型会话，完整产物快照保留和强制只读隔离仍待验收。 |
| 编辑／写稿 | `<运营项目.workspace>/drafts/<日期-选题标识>/`，必要时附加唯一后缀 | 文件保留；每次新调用，不传 resume，也不记录写稿 session ID。Claude 关闭会话持久化；Codex／DSH 可能保留原生历史，但 Perpetua 未统一索引。 |
| 选题、内容审稿 | `perpetua-topics-*`、`perpetua-review-*` 临时目录，结束清理 | Claude 使用 `--no-session-persistence`，Codex 使用 `--ephemeral`；DSH headless 新调用。保存业务结果或冻结审稿包，不记录用于续接的 session ID。 |
| 研究／探索 | `perpetua-research-*` 临时目录，结束清理 | 与上述临时调用相似；数据库保存探索尝试、报告版本和证据记录，尚无稳定 Idea 材料目录。原型通过工程桥接在授权项目的新会话和 worktree 中执行。 |

入口与运行参数见 [启动装配](../src/core/entry.ts)、[秘书](../src/core/secretary-agent.ts)、[工程与 QA](../src/core/engineering-delivery.ts)、[内容运营](../src/core/operations.ts)、[研究](../src/core/idea-exploration.ts)。选题、审稿和研究清理 scratch 不等于删除 DSH 原生会话：代码未显式关闭 DSH 持久化，也未删除其原生历史；准确边界是 Perpetua 不追踪、续接这些会话。

Perpetua 业务数据库默认在 `~/.perpetua/employee.sqlite`，可用 `PERPETUA_EMPLOYEE_DB` 改位置；这里保存成员与记忆、工单、秘书问答、部分会话引用和结构化证据，不是所有后端的完整 transcript 归档。秘书目录随数据库父目录配置，并保留 `memory.md`。项目发现读取 Claude 的 `~/.claude/projects/`、Codex 的线程索引，以及 DSH 的 `sessions/` 与 `storages/`；DSH 默认根为 `~/.dsh/`，支持 `DSH_HOME`。这些读取用于发现，不替代后端的历史管理。[会话发现](../src/core/project-discovery.ts)

只有秘书显式调用 DSH Desktop 的工作区注册与会话接口；其他岗位走 headless CLI，现有工程会话可被发现和续接，但没有全员统一的 Desktop 分组保证。[DSH Desktop 接入](../src/core/dsh-desktop.ts)

待补项包括：稳定员工个人空间的幂等配置、非代码项目的默认目录配置、持久 Idea 材料目录、跨岗位的员工／项目／工单／会话索引、后端历史能力展示，以及统一的续接、换工具和目录迁移。已有内容稿件目录与工程会话记录可被迁移复用；不能把文档中的默认路径当作已经部署的目录。

## 7 验证入口与剩余边界

受控验证入口包括：[成员与记忆](../test/employee-team.test.mjs)、[通用工单移交](../test/work-request-assignment.test.mjs)、[团队 API](../test/team-control.test.mjs)、[工程交付](../test/engineering-delivery.test.mjs)、[内容](../test/operations.test.mjs)、[实验室](../test/idea-exploration.test.mjs)、[秘书与版本](../test/secretary-agent.test.mjs)、[工作台](../test/owner-dashboard.test.mjs)。这些文件覆盖重启、重复输入、版本变化、额度与取消等场景；通过数量以该次实际运行结果为准。

本次环境未验收真实 Codex／Claude Code／DSH 调用、公众号实际上传或长期业务效果。浏览器运行时二进制缺失且下载被拒绝，工作台目前只有脚本语法和 DOM 目标检查，浏览器用例不能算作已通过。

工程已具备按工作区冲突选择独立 worktree 的能力；自动 PR、合并及通用 CI 证据采集仍未提供。自由拆解任意长期目标、周报、更多运营渠道、内容来源真实性的全面独立核验和多项目长期试点仍需后续工作。工程与内容的部门调用账本也尚未全部并入通用 Reservation／Dispatch；实验室复用通用预算不代表所有资源治理已经统一。

# 13 接口、事务与存储
## Control API
首版 authenticated local HTTP/IPC，远程默认关闭。Command envelope: schemaVersion, commandId/idempotencyKey, authenticated actorType/actorId, scope, expectedVersions, correlationId, causationId, payload, canonicalDigest。规范 JSON 排序、整数单位；服务端确认身份和摘要。相同 key+digest 返回原裁决；冲突拒绝。结果 verdict/reason/entityVersion/decisionId。读模型只读、cursor 补读，可重建。
命令族：Idea/Charter/Responsibility/Goal/Commitment、Cycle/Plan/Task、Mandate/Approval/Pause/Revoke/Stop、Budget/Reserve/Settle、Source/Observation、Evidence/Evaluation/Outcome、Memory/Experience、Role/WorkRequest、Integration/Channel、Content/Publication/Measurement、Metric/Experiment/Feedback、Asset/Node/Placement/Service/Deployment、Finance/Report。命令名称可细化但不能绕开统一裁决。查询 PortfolioStatus, ProjectHealth, GoalProgress, PendingDecisions, BudgetExposure, ExecutionHistory, AuditTrail, Reports, AssetStatus。CLI init/start/status/stop/project/goal/budget/approve/reject/pause/resume/report/audit。
## 原子事务
| 边界 | 同事务写入 |
|---|---|
| ingest | integration-scoped inbox receipt + all authorized observations and wakeups in the accepted scope set + cursor |
| cycle claim | generation + checkpoint + consumed trigger refs |
| admission | decision + budget/capacity holds + dispatch/placement + outbox |
| claim | dispatch lease owner/incarnation/epoch + event receipt |
| action authorization | final gate + approval consumption (如需) + action intent + outbox |
| execution result | event receipt + dispatch result/unknown + evidence refs + verifier outbox |
| evaluation | evaluation/outcome + commitment update + wakeup + audit |
| settlement | usage receipt + ledger + reservation state；unknown 独立 pending |
| revocation | policy/grant revision + invalidation + cancel/wakeup outbox |
| publication confirmation | verified external receipt + Publication.published + per-window Measurement Commitments + durable wakeups + audit |
| metric correction | immutable observation revision + evaluation/review wakeup；报告更正另行幂等投递 |
| deploy verification | release evidence + Deployment.verified + service currentDeployment CAS + maintenance wakeup |
外部 IO 均在事务外；CAS 失败重读。Publication unknown→published 的核对走同一确认事务，重复回执不重复承诺；unknown 保留 action intent。验收与费用结算可独立完成，不能因 verifier 不可用丢失费用。节点事件去重与核对服从 23。

source 标识包含 IntegrationInstance。一次被接受的收件可按各项目独立授权生成多条 Observation，收件、授予范围内的全部投影与游标同事务提交。重投不得重新推导已处理范围。需要用历史事实支持新项目时，走显式回填命令并重新校验授权。

微信公众号只读统计可以复用项目的发布主机。在「设置 → 渠道账号 → 公众号只读接入」选择项目，使用发布主机上配置的 AppID 授权。手动查询、历史回填及阅读复盘都经该主机请求微信。主机从 `~/.perpetua/wechat.env` 读取凭据，每次查询取得可用的稳定令牌，本机只收到统计响应。`GrantWechatArticleRead` 将账号绑定到项目，`RevokeWechatArticleRead` 结束采集授权。`perpetua employee wechat-read FILE` 接收 `projectId`、`accountId`、`publishedOn`（北京时间的发布日期）。`wechat-reads [AFTER_SEQUENCE]` 返回版本化文章清单与证据摘要。项目未配置发布主机时，仍可由 daemon 用 `PERPETUA_WECHAT_ACCOUNT_ID` 和 `PERPETUA_WECHAT_ACCESS_TOKEN` 直连，或者在设置页临时填写令牌。[官方图文发表总数据](https://developers.weixin.qq.com/doc/subscription/api/wedata/news/api_getarticletotaldetail.html)

桌面 Owner 工作台连接本机 Employee 后，选择已激活的项目，在「公众号只读接入」中填写账号标识和 Access Token，点击「保存并授权读取」。设置接口 `POST /v1/wechat/setup` 需要 Owner 控制令牌和项目当前版本。保存时在本机建立读取配置，返回项目与账号标识。凭据仅保存在守护进程内存，服务重启或令牌过期后可在同一入口重填。已有项目授权沿用原版本，排队补拉可继续使用更新后的令牌。

公众号草稿箱上传回执丢失时，文章页可用「核对草稿箱上传结果」登记人工核对。先确认原执行已结束，再核对对应公众号和此次稿件版本；记录匹配原上传的媒体 ID，或确认这次操作未写入。系统按原上传决定保存不可变核对凭据。这个操作不会上传、重推或把工单标为公开发表。查不到原版本的确切授权和主机时，不能登记为已写入。

`ScheduleWechatBackfill` 提交 `backfillId`、`accountId`、`beginOn`、`endOn`，后台从起始日到结束日逐日只读补拉。`wechat-backfills [AFTER_SEQUENCE]` 显示下一待完成日、重试与阻塞原因。接口明确为当前的空文章列表可确认该日完成。若已返回文章却没有统计明细，或任一已返回统计日缺少阅读人数，任务停留在同一发表日并保留快照，原因记为 `wechat_read_users_missing`。明确报告的零阅读可通过；分享、收藏等可选字段缺失时继续保留未知值。延迟和时效未报告的响应留存证据并继续等待。授权错误立即阻塞，普通失败有限重试。Owner 可用 `ResumeWechatBackfill` 或 `CancelWechatBackfill` 提交 `backfillId`。授权轮换或撤销取消旧任务。

`DiagnoseWechatArticleReach` 使用 `accountId`、`target`、`baseline`、`windowDays`（1–30）、`cohortEvidenceDigest` 和 `expectedRevision`（首次为 0）。文章选择器包含 `publishedOn` 和 `articleId`。Owner 提供可比受众证据及同账号的历史文章。报告按北京时间核对同龄累计阅读人数，引用所用来源快照与版本。`perpetua employee wechat-reach [AFTER_SEQUENCE]` 可查历史报告及数据缺口。

Owner 用 `perpetua employee owner-message FILE` 提交 `messageId`、`threadId`、`text`、`projectCandidates` 和可选 `attachmentDigests`、`intent`、`clarifiesMessageId`。当前意图支持暂停、恢复、项目预算和优先级。澄清消息必须属于同一会话。用 `confirm-owner-message FILE` 明确提交 `messageId` 和原 `proposalDigest`，`owner-messages [AFTER_SEQUENCE]` 可查处理历史。`employee schema owner-message` 和 `employee schema owner-message-confirmation` 可导出契约。

Employee daemon 的本机监听地址根路径提供 Owner 工作台。输入 `PERPETUA_CONTROL_TOKEN` 后，页面读取 `/v1/status` 和 `/v1/inbox`，并通过 `/v1/owner-messages/confirm` 提交对话确认。没有令牌时只能访问静态界面资源。

`perpetua employee export-project PROJECT_ID` 从认证 daemon 导出单个项目的经营 JSON。输出以 `schemaVersion: 1` 标识一个 SQLite 一致性快照，包含项目状态、待决事项、风险、当前保留的经营报告、事件和裁决历史。导出省略工作区路径。用于迁移与灾备的数据库及产物另以 `employee backup` 保存。

Owner 用 `ConfigureGitHubReleaseSource` 配置 GitHub 公开 Release 轮询，提交 `sourceId`、`repository`（`owner/repo`）、`intervalMs`（至少 300000）和 `maxAgeMs`。`RevokeGitHubReleaseSource` 停止采集，`RebaselineGitHubReleaseSource` 显式恢复有覆盖缺口的来源，两者提交 `sourceId`。三条命令都需要项目当前版本。`perpetua employee sources` 显示 `kind: github_releases`、仓库、健康状态、最近检查时间、下次轮询和本地游标。证据通过 `perpetua employee observations` 查询。

本机 DSH 文本派发处于 unknown 时，Owner 可通过 `ReconcileDshDispatch` 提交核对结论。使用状态查询返回的 `dispatchId`、`operationId` 和本地核对证据的 SHA-256 `evidenceDigest`。证实进程停止时提交 `finding: { kind: 'process_stopped' }`。用量确认则单独提交 `finding: { kind: 'fixture_usage_verified', usedUnits: 0 }`，模拟用量允许 0 或 1。裁决记录证据摘要和 Owner 确认，保留原派发的 unknown 状态。

Codex 文本派发异常中断后，Owner 可提交 `ReconcileCodexDispatch`。命令携带状态查询返回的 `dispatchId`、`operationId`、停止证据的 SHA-256 `evidenceDigest` 与 `finding: { kind: "process_stopped" }`。确认停止后释放本机槽位，原派发保留 unknown 状态，用量预留仍待对账。后续任务按原有授权、额度和预算重新检查。

若守护进程在记账前退出，启动时会先核验仍在运行的派发是否已保存完整用量回执。完整回执按原操作 ID 结算并核验输出。输出摘要不匹配时仍登记真实用量，结果标记验收失败。缺失或无法通过校验的回执继续进入未知状态。

Owner 可用 `ReplaceFixturePublication` 修订尚未启动的渠道发布意图。提交原 `publicationId`、新 `replacementId`、`revisionId`、`content` 和 `expiresAt`。系统沿用目标、渠道和测量窗口，原意图取消与新提议创建同事务。新提议按新的摘要审批。

Owner 用 `AuthorizeFixtureExperiment` 冻结模拟发布实验，提交 `experimentId`、`goalId`、`hypothesis`、`evidenceDigest`、`endsAt`、`maxPublications` 和 `guardrail`（`windowMs`、`stopOnUnknown`）。在 `ProposeFixturePublication` 中传入 `experimentId`，发布摘要绑定实验设计，替换提议继承该绑定。`StopFixtureExperiment` 接收 `experimentId` 和 `reason`。状态及经营报告显示冻结设计摘要、停止证据和待核对发布数。

使用 `AssessFixtureExperiment` 复算已停止的实验，提交 `experimentId` 和 `expectedRevision`（首次为 0）。证据或覆盖状态变化时生成新版本，相同结果保留原版本。`perpetua employee experiment-assessments [AFTER_SEQUENCE]` 可查历史快照，每版列出所用读数版本、证据摘要、覆盖缺口和模拟费用。当前结论为未定，归因范围为观察。

用 `RecordPublicationEngagement` 登记已验证发布窗口的阅读、曝光和点击。提交 `commitmentId`、`externalId`、`cohortId`、`revision`、`observedAt`、`evidenceDigest`，以及 `reads`、`impressions`、`clicks`。未知字段填 `null`。`DiagnosePublicationReach` 接收目标 `commitmentId`、`baselineCommitmentIds`、`expectedRevision`（首次为 0）。运行 `perpetua employee publication-reach [AFTER_SEQUENCE]` 读取各次诊断、证据缺口和候选实验。

本机托管清单部署使用 `RegisterLocalService`（`serviceId`、`goalId`）、`RegisterLocalRelease`（`serviceId`、`releaseId`、`content`）、`ProposeLocalDeployment`（`deploymentId`、`serviceId`、`releaseId`、`expiresAt`，回滚时提供 `rollbackOf`）和 `ApproveLocalDeployment`（`deploymentId`、`digest`）。摘要绑定发布内容、当前部署基线、目标及章程版本和 `local-manifest.v1`。结果未知时系统自动核对一次；Owner 可用 `RecheckLocalDeployment` 提交 `deploymentId` 进行再次核对。项目状态和经营报告显示最后验证部署和当前待核对记录。

登记服务时可设置 `verifyProcess: true`，配合 daemon 的 `PERPETUA_LOCAL_SERVICE_PROBE_PORT` 选择 `local-manifest-health.v1`。服务应在 `GET /v1/managed-health/{healthProbeKey}` 返回实际加载版本。健康响应使用 HTTP 200，并包含 `healthy: true`、`serviceKey`、`operationId`、`deploymentId`、`releaseId` 和 `releaseDigest`。`healthProbeKey` 从项目服务状态读取。批准摘要绑定 runbook 和注册时固定的本机端口。核对成功时状态显示 `healthEvidenceDigest`。

本机 Employee 停机后，可用 `perpetua employee backup DIRECTORY` 创建新备份目录。命令获取 daemon 数据目录锁，以 SQLite Backup API 导出数据库，复制已引用产物并生成摘要清单。用 `perpetua employee verify-backup DIRECTORY` 只读检查数据库及产物。备份目录包含工作数据，应按原数据的访问权限保存。

`perpetua employee restore-backup BUNDLE NEW_DIRECTORY` 可将已验证的备份恢复到新目录。恢复副本记录来源摘要及新控制端世代，数据库持久冻结。用 `perpetua employee recovery-status DIRECTORY` 只读查看历史项目状态、待核对派发和预算预留。冻结副本拒绝启动 daemon。

有托管清单的备份采用 v2 清单，包含 `managedTargets`。每项区分已验证文件、已落地待核对文件、应存在但缺失的文件和从未部署的服务。`verify-backup` 核对文件、操作证据及 SQLite 记录的关系。`restore-backup` 将已记录的文件恢复到新目录，`recovery-status` 显示所属 Owner 的托管清单证据和最近已验证部署。v1 备份仍可恢复，已有服务的托管文件覆盖状态显示 `legacy_unpacked`。


有保留的工作区索引时，备份采用 v3 清单。它在数据库之外核对并保存 Perpetua 已登记的文件：私有会话证据、员工空间中的会话材料、Perpetua 保留目录中的已登记项目和想法产物。恢复把这些文件和登记路径一并还原到新目录；缺失或摘要不符的未清理文件会使备份失败，明确清理过的记录不要求仍有文件。v1/v2 清单仍可校验和恢复，但不能补回其未收录的工作区文件。任何版本都不会遍历项目工作区、复制未登记的工作文件、外部项目目录、未登记的凭据或后端原生会话历史；需要单独备份这些数据。恢复仍需核对外部依赖，不能据此直接解除冻结。

`perpetua employee recovery-check DIRECTORY` 在恢复目录锁下复核本 Owner 的文件和进程健康，列出待核对派发、预算状态及未知财务回执。使用与注册服务匹配的 `PERPETUA_LOCAL_SERVICE_PROBE_PORT` 进行回环健康查询。结果记录为绑定恢复世代的不可变检查报告，`recovery-status` 提供最近一次检查的标识和摘要。原部署指针、派发、预算和冻结标识保持原样，切换前仍需取得旧控制端隔离与外部账本核对证据。

Owner 用 `BeginResponsibilityTransfer` 发起本地转交。参数包含 `transferId`、接收方 `targetEmployeeId`、`expiresAt` 和 `acceptanceDigest`。凭据为 32 个随机字节编码成小写十六进制，摘要为该凭据字符串的 SHA-256。接收方在本机请求 `POST /v1/responsibility-transfers/{transferId}/accept`，将凭据作为 Bearer token。它仅授权该次接任。待确认期间停止领取新计划和派发，已经启动的工作须完成验收或核对后才能接任。过期的转交保持冻结，Owner 可用 `CancelResponsibilityTransfer` 取消并恢复原责任人的调度。

Owner 用 `DecideCommitment` 裁决本项目仍待兑现的承诺，提交 `commitmentId`、`disposition`（`waived` 或 `cancelled`）和 `reason`，并提供当前项目版本。裁决是终态。项目状态显示裁决原因和时间，经营报告在 `closedCommitments` 单列本期裁决。

`ProposeWorkRequest` 冻结 `requestId`、`goalId`、来源和接收角色、交付物、`expected`（本机验证文本）、`evidenceDigest`、`deadline`、`maxUnits`、`dependencies` 和 `acceptanceDigest`。Owner 将一次性凭据交给接手者，生成方法与责任转交一致。接手者持 Bearer 凭据调用 `POST /v1/work-requests/{requestId}/accept` 或 `/reject`。接受后仍须满足现行 Mandate、项目及组合预算、已验收依赖和期限。`CancelWorkRequest` 用 `requestId` 和 `reason` 取消尚未启动的请求。项目状态与报告显示交接及验收结果。

DSH 文本交接冻结目标当前的提示词，`expected` 须匹配目标标准。Owner 用 `GrantDshWorkRequestMandate` 提交 `requestId` 和 `expiresAt`。授权只供该项已接手的请求使用，期限须在交付截止时间内。`RevokeDshWorkRequestMandate` 提交 `requestId`，取消未启动派发或停止对应在途会话。未知用量进入原有核对流程。

Owner 可用 `ConfigureOwnerAttention` 开启本地待审批摘要。命令校验请求中的项目版本，配置按 Owner 生效。参数包含 `intervalMs`、时区内的 `dailyLimit`、单份摘要的 `maxDecisionsPerDigest`、`timeZone` 和可选的 `quietHours`。静默时段使用当地分钟数 `startMinute` 和 `endMinute`，支持跨午夜。将 `dailyLimit` 设为 0 可关闭摘要。`perpetua employee attention [AFTER_SEQUENCE]` 可读取策略和历史摘要，待决定事项仍可在收件箱查看。

Owner 用 `SetPortfolioBudget` 设置所有项目共用的模拟用量上限，参数为非负整数 `units`。命令使用所属项目当前的 `expectedVersion`，写入后唤醒该 Owner 的活跃项目。执行须同时满足项目上限与组合上限。若下调上限后当前敞口超限，系统拒绝新增预留和未启动的派发，保留在途记录及未知费用。`GET /v1/status` 和 `perpetua employee status` 返回 `portfolioBudget`，包括 `limitUnits`、`settledUnits`、`heldUnits`、`unknownUnits` 和 `committedUnits`。`limitUnits` 为 `null` 表示尚未设置组合上限。

Owner 用 `RecordLocalPlanningAllowance` 录入多个项目共享的本机规划额度证据。参数为 `observedAt`、`validUntil`、`evidenceDigest` 和 `reading`。已知余额用 `{ state: 'known', remainingCalls }`，未知余额用 `{ state: 'unknown' }`，Owner 可显式提供 `conservativeCalls`。启用后，余额未知且无保守额度、余额耗尽或观测过期时，本机模型调用暂停。`status` 的 `planningAllowance` 显示来源摘要、观测时间、有效期、共享用量和状态。现有项目授权与日限继续检查。

Owner 用 `RecordFinanceReceipt` 登记项目财务回执。`sourceId` 与 `receiptId` 在 Owner 范围内标识同一回执，`revision` 从 1 连续递增。每版记录 `currency`、`kind`（`income`、`direct_cost`、`income_refund` 或 `cost_refund`）、`occurredAt`、`evidenceDigest` 和 `reading`。已知金额用非负整数最小货币单位 `amountMinor`，未知金额使用 `quality: unknown`。`perpetua employee finance [AFTER_SEQUENCE]` 按游标读取历史版本。项目状态和经营报告按币种汇总最新版本，金额以十进制字符串保存精度，未知记录数与已知净额单列。

可在新建的 `direct_cost` 回执中用 `codexUsage: {operationId, evidenceDigest}` 关联同一项目的用量证据。操作 ID 与用量摘要取自 `codex.turn_metered` 事件。回执顶层的 `evidenceDigest` 则记录账单来源。每个回合最多关联一条直接费用回执，连续更正须保留同一关联。金额未知时可先登记，收到金额后用下一版本更正。组合订阅账单仍使用共享账单接口。

Owner 用 `RecordCustomerFeedback` 登记已有项目的反馈摘要，提交 `feedbackId`、`sourceId`、`externalRefDigest`、`evidenceDigest`、`observedAt`、`topic` 和 `summary`。使用去标识的简述。入库过滤常见邮箱、号码、IPv4、链接和若干凭据格式。`ReviewCustomerFeedback` 接收 `feedbackId`、`revision`、`disposition`、`reason`，首次裁决从 1 开始，暂缓可续审。`perpetua employee feedback [AFTER_SEQUENCE]` 按收件游标返回最新裁决，裁决变化也可从 `events` 读取。投诉、退款和对外承诺单列在 Owner 收件箱。

共享账单用 `RecordSharedFinanceReceipt`。参数沿用回执标识、币种、时间、证据和读数，使用 `allocations` 提交每个项目的 `projectId` 和 `amountMinor`。请求所属项目用于授权与审计，费用按明细归属。每次更正提交该版本的完整分摊。未知金额的账单使用空分摊。`perpetua employee finance` 返回历史分摊，以及 `shared` 中按币种汇总的已知总额、已分摊金额、待分摊余额和未知账单数。项目状态和经营报告将 `allocatedCostMinor` 单列。

Owner 用 `GrantLocalNode` 为活跃或暂停项目配置本机节点授权，参数为 `maxSlots`（1–16）和 `expiresAt`（毫秒时间戳）。`RevokeLocalNode` 接收空 `payload`。两条命令都校验项目版本。项目状态中的 `localNodeAccess` 显示授权版本、限额和占用情况，领取仍检查节点能力、静态项目范围和总槽位。设置 `PERPETUA_REQUIRE_LOCAL_NODE_GRANTS=1` 后，允许范围内未授权项目的旧排队派发会被取消。默认模式为未配置的既有项目保留一个槽位，显式撤销或过期的授权始终阻止派发。

项目状态的 `planningFailure` 返回连续失败次数 `failures`、失败分类 `reason` 和下次重试时间 `retryAt`。失败记录存在且 `retryAt` 为 `null` 时，自动规划已停止。Owner 用 `RetryPlanning` 恢复有失败记录的活跃项目，提交当前 `expectedVersion` 和空 `payload`。恢复后的提议仍须通过原有的授权和预算检查。

设置 `PERPETUA_LOCAL_PLANNER_PORT` 可连接 Owner 管理的本机 Ollama 兼容服务。每个启用的项目须提交 `ConfigureLocalPlanner`，包含 `model`、`maxCallsPerDay` 和 `expiresAt`。`RevokeLocalPlanner` 使用空 `payload`。服务收到授权候选目标和有界的项目上下文，只返回选择与理由。项目状态显示 UTC 日窗口、已计调用、授权版本和到期时间。请求开始前扣减一次额度，失败或重启保留该记录。服务部署方负责本机服务及其数据处理配置。[Ollama Chat API](https://docs.ollama.com/api/chat)

Owner 用 `RecordProjectMemory` 记录有来源的项目事实或假设。命令携带 `memoryId`、`kind`、`text`、`observedAt`、`validUntil`、`evidenceDigest`，以及可选的同项目 `supersedesId`。通过 `perpetua employee memories [AFTER_SEQUENCE]` 查询。规划接收同项目最近 20 条有效记录，派发会复核引用的记录是否仍有效。Owner 用 `WithdrawProjectMemory` 清除当前库中的正文并保留审计元数据。已导出备份及派生产物的保留策略独立处理。

Owner 用 `RecordExperienceCandidate` 从已验收的同项目成果记录经验候选。命令携带 `memoryId`、`sourceOutcomeId`、`text` 和 `validUntil`。复核用 `ReviewExperienceCandidate`，需提供候选登记后同项目同目标版本的验收 `evaluationId`、`verdict` 和 Owner 提供的 `countercheckDigest`。通过的验收支持 `validated`，失败的验收支持 `rejected`。经验只有在复核通过、仍有效且来源目标版本仍匹配时才进入规划上下文。历史状态与来源可通过 `memories` 查看。
`RequestWorkspaceSnapshot` 使用项目当前 `expectedVersion`，接收 `goalId`、`revision`（40 位 Git 提交 SHA-1）、毫秒时间戳 `expiresAt` 和 `files`。`files` 包含 1–8 个不重复的 `{path, sha256}`，总内容上限 32 KiB。仓库取项目登记的工作区，必须位于守护进程配置的 `PERPETUA_WORKSPACE_ROOT` 下，并使用有独立 `.git` 目录的本机仓库。成功时 `workspace.snapshot_verified` 记录受管产物引用及验收摘要。内容保存在本机产物目录，按项目产物敏感信息处理。

`RequestCodexText` 使用项目当前 `expectedVersion`，接收 `goalId`、`prompt`、`expectedSha256` 和毫秒时间戳 `expiresAt`。授权包括将 `prompt` 发送给本机 CLI 所登录的提供商。可选的 `snapshot: {artifactRef, evidenceDigest}` 显式授权一并发送该快照的提交号、相对路径及 UTF-8 文件内容。两个字段取自同项目、同一目标版本的 `workspace.snapshot_verified` 事件。启动前核对产物原始字节摘要，读取失败时取消派发并释放预留。验收对模型最后回复去除首尾空白后计算 SHA-256。`codex.turn_metered` 关联受管产物、输出验收和运行用量。一个派发结算一个项目执行单位，token 回执供后续计量和对账。

## 存储
SQLite WAL 单写者，迁移、备份与失败停止。权威表按 04 聚合建立；另有 inbox,outbox,wakeups,command_receipts,audit_events,action_intents,usage_ledger,resource_grants,schema_migrations,publication_receipts,measurement_specs,control_incarnations,node_enrollment_tokens,node_event_receipts,service_observations,report_revisions。避免重复权威字段；投影可重建。项目/owner 复合 FK；idempotency、source/eventId、dispatch task/attempt、event identity tuple、approval consumption、publication intent、measurement subject/window/metricVersion、usage provider/account/receipt、artifact scope/digest 唯一；active responsibility accountable owner、active cycle generation 唯一。指标 key 必含 subjectRef、窗口、维度、源 revision；读取最新有效版本不累加更正。账本整数非负上限，退款/更正独立类型。秘密仅 secretRef。
完整机器可读 JSON Schema、SQL migrations、状态转换 guard 与 contract fixtures 是 M0/对应专业阶段交付，不声称此文已是可运行 schema。

## 讨论室

使用本机 Owner 控制令牌。用户指定想邀请的人，服务端按当前 Owner 核验在岗状态、员工版本、执行工具、互斥身份及项目权限。客户端不能指定回复、执行身份、费用或接纳结果。

| 入口 | 请求与行为 |
| --- | --- |
| GET /v1/inbox | designRoster 包含可选员工、执行器、主题和视角。designs 返回讨论摘要及工单链接，只有 decision 进入决定队列。 |
| POST /v1/designs | source、request、project（可空）、panel。subject 为 idea、content、growth、upkeep 或 product 时走开放讨论。省略 subject 走比较模式。可给 calls 和 hours。开放讨论另给 rounds（1–3）即为研讨室第二版，calls 至少为人数 + 2 + 3 × rounds。按 Owner、项目或独立范围、来源去重，载荷冲突拒绝。 |
| GET /v1/designs?room=… | 返回一间讨论室的轮次、纪要、人员、阶段、观点和关联工单。用 project=… 可按项目查询。 |
| POST /v1/designs/actions | room、version、kind。followup 提交 message，replace 提交新 source、request 和 panel。比较模式 decide 还要 revision、issue 和 selection。resume、cancel 不接受额外字段。历史研发授权走原 authorize 和 withdraw，不能用于新成员列表。 |
| POST /v1/designs/actions（研讨室） | note（source、message）插话；call（source、seats 1–2 个讨论者座位号、可选 message）点名；wrap（source）收尾。这三种不需要 version，按 source 去重，载荷不同则拒绝。pause、continue 需要 version。plan（version、revision、source、plan 类型、brief）从当前纪要写方案；revisePlan（version、plan、digest、source、message）要求修改最新版；confirmPlan（plan、digest、review 7–180 天，默认 30）只确认通过复核的最新版并定复盘日。review（version、plan）对已确认方案开一轮复盘，重复请求不另开。plan 可加 second（布尔）要求第二位复核人，技术 RFC 和阶段计划默认为是。lesson（employee、memory、verdict=confirm|void）确认或作废一条复盘经验，重复请求幂等。公开回应可返回 pass=true 表示无新增。 |
| POST /v1/designs/tickets | room、version、revision、kind（lab、engineering 或 operations）、project、projectVersion、title、brief、criteria、confirmed=true。仅 lab 另需 units（1–20）。确认后返回 ticket。 |

panel 每项包含 id、version、kind 和 focus，均取自名册。第一位主持，其余独立发言。开放模式 2–5 人，比较模式 3 人。旧版 reviewers 与 panel 互斥。任务标题最多 160 字，说明最多 1700 字，交付要求最多 1000 字。调研需求和想法同时提交，失败一起回滚。研发在异步准备后再核验一次。每个来源轮次、每种类型只转出一单。重放完全相同的确认返回原工单号，不重复调用部门。

研讨室的 design_work.floor 记录本轮公开回应进度、点名队列、暂停和待答问题。discussion_notes 保存用户插话、点名、收尾和方案修改要求，带原始 source 和在共享记录中的位置。discussion_plans 保存方案类型、要求、来源纪要版本、已确认的版本摘要、复盘日、复盘轮次和复盘结论；复盘轮真正收尾后，纪要的 lessons 才按座位写入 employee_memories（confidence=unverified，sourceRef 为 discussion:<room>:<plan>，一年有效）；确认时以 confidence=verified 的新记录取代，作废时撤回并清空正文；复盘日、复盘轮次、结论和复核人在 workshopReviewMigration 中以重建表方式新增；reviewed 只在复盘真正收尾时写入，确认新版本时清空；已邀请成员的会议只校验员工身份和版本，执行工具在每次调用时按员工档案或所属环节重新解析；方案各版和复核是 design_turns 中的执行回执，复核绑定版本摘要。GET 返回 workshop、rounds[].record、rounds[].board 和 plans（各版、复核、状态、Markdown）。

design_work 的 project 可空，独立话题有独立的唯一索引。discussion_rounds 保存每轮问题和版本，design_turns 用执行尝试绑定回复。discussion_handoffs 保存转单载荷和目标单号。新工作台按用户确认创建业务记录，不修改历史轮次。进程退出、模型回复、业务接纳分别判断。旧有比较流程的研发授权和交接记录继续保留。

## 产品运营快照

`POST /v1/projects/:projectId/product-operations/snapshots` 使用已有 Owner 控制令牌，请求上限 4 KiB。请求是 TradingAgents 只读采集脚本输出的 v1 JSON（`source: "tradingagents.sqlite.v1"`、UTC 毫秒 `capturedAt`、`windowStart`、`newAccounts`、`olderReauthenticated`、`scheduledRules: { active, failed }` 和 `unansweredFeedback`；四个指标可为 `null`）。正常返回 `recorded` 或 `duplicate` 及同一 report ID；缺项目为 404，项目未交接/未启用、快照时间冲突或过时为 409。拒绝额外字段，不允许传摘要、用户数据或控制动作。

首次导入按观测时间而非接收时间判断：超过 48 小时返回 409 `snapshot_expired`；四项均为 `null` 返回 409 `snapshot_empty`，两者都不替换原快照。项目仍有权限时，已经登记的相同观测即使过期、被新版取代或服务已重启，也返回原报告的 `duplicate` 回执，不重新推送。

`GET /v1/inbox` 有快照时返回 `productOperations`，含当前项目最新快照、摘要和报告 ID。超过 48 小时仍可查原数字，摘要改为提醒重新采集，不再用旧数字给处置建议。部分 `null` 显示未知。

`GET /v1/department-reports` 可查各次观测；运营报告的 `evidenceRefs` 可引用对照报告。`productOperationsCoveredBy` 表示这组指标已有相同的简报信号，值是原报告 ID，不表示本次观测已送达。查看 `GET /v1/secretary/feed` 核对实际入简报的报告。详见[运营部](24-secretary-departments.md#33-运营部)。

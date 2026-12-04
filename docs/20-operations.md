# 20 运营、支持与增长
运营责任是用户价值、采用、传播、社区与反馈，不是发布机器人。Observe→Diagnose→Hypothesize→Plan/Experiment→Govern→Execute→Measure→Review→Continue/Wait 是通用认知循环模板。

## 内容团队的员工职责

目标配置见 [26](26-secretary-led-team.md)：运营部的内容编辑负责素材组织、写稿与修订；内容审稿人独立核查稿件事实、引用、技术表述、逻辑与表达；渠道运营负责受众分析、选题与排期建议、已授权的渠道操作和效果复盘。成员有稳定身份、指令、记忆与在办承诺，可单独接职责匹配的工单。选题、策略和对外动作仍按 Owner 的授权边界办理。

研发 QA 验证软件交付，内容审稿人验证文章，两者分别绑定受检版本和标准。技术结论有疑问时，审稿人可向研发请求证据，保留自己的审稿责任。作者与独立审稿人必须是不同员工身份与执行上下文；兼任其他运营职责不改变这一约束。稿件、审稿与上传的已有实现及其边界仍以 [25](25-responsibility-loops.md) 为准，具名岗位与成员记忆是待实现扩展。

## 渠道策略与机会
ChannelStrategy 是 Charter 可选版本子配置：账号/渠道、AudienceProfile（目标群体与需求证据）、EditorialPolicy（主题/风格/频率、禁区、社区规则）、主要指标、预算、观察窗口、复查。策略变化需按委派等级裁决，不以模型偏好自动换品牌。Opportunity Discovery 观察公开需求、竞品、趋势与潜在渠道，输出 evidenceRefs、假设、相关目标、价值/成本/风险、验证办法；进入 Idea/Portfolio 评估，不自动建项目或发帖。
开源关注真实采用/安装障碍、访客、clone、下载、贡献、Stars；公众号/自媒体关注曝光、阅读、互动、分享、关注；游戏/SaaS 关注激活、留存、流失、收入。候选指标依数据能力，代理指标不等于真实用户。用户支持见 19。
## 创作、发布、测量分离
Content 管理草稿、审核和不可变 ContentRevision；一稿可多 Publication，每个账号/目标/计划动作有独立 intent 与授权。Publication 状态按 04；授权绑定 revision hash、目标账号、时间、策略；修改重新裁决。发布前最终 gate→action intent→外部调用→回执或 unknown。未知先 reconcile，不盲重发；明确未发生且重新授权才可新 intent。撤回/编辑是新动作，不删除历史。人工发布包保留 hash，Owner 回执或平台证据核对后确认。Campaign 组合内容与渠道、预算、受众、护栏、指标；不替代 Publication。
## Measurement Commitment
每次确认 published 或活动实际发生，按配置窗口（例如24h/72h/7d，非统一强制值）及 metricVersion 建立普通 Commitment subtype+MeasurementSpec，唯一键 subject/window/metricVersion。确认回执、承诺及唤醒同事务（13）。窗口结束是最早可采集时间，Commitment 的 dueAt 是兑现期限，retryDeadline 是自动补测期限，三者按此顺序冻结。到期未验收即显示 overdue，允许在 retryDeadline 前继续受控补测。超过补测期限时报告缺口，等待新数据事件或 Owner 裁决。通过冻结标准才可标 fulfilled，Owner 可明确 waive/cancel。已 fulfilled 的历史承诺遇到平台修订时追加 Outcome/report 更正，必要时创建有依据的重评承诺。活动取消后保留已发生的发布和测量义务。
## Channel Adapter
capabilities/health/readMetrics/readFeedback/preparePublication/publish/reconcilePublication；可选 update/withdraw/spend/reconcileSpend。读写凭据分离，优先官方 API/授权导出，unsupported 返回明确错误；不绕过平台规则。外部写操作走可信 Broker，禁止刷量、垃圾推广或虚假身份。低表现先核对数据质量、基线、曝光/点击/来源，不能仅凭低阅读断言具体原因；提出可证伪假设，低成本实验、记录结论与局限，反馈产品。

公众号读侧采用 `getarticletotaldetail` 的文章 ID 和发布日期，每次请求一天。逐日记录覆盖从发表至统计日的累计区间，阅读人数、点赞、分享、留言和收藏等保留官方口径。Owner 可调度指定日期范围的后台补拉，快照与进度同事务，重启从首个未完成日期继续。诊断通过同账号先期文章及 Owner 提供的受众证据比较同龄累计阅读人数，记录缺失、延迟和未成熟窗口。真实账号验收及滚动追加日期仍待受控试点。[官方统计口径](https://developers.weixin.qq.com/doc/subscription/api/wedata/news/api_getarticletotaldetail.html)

集成构建使用 v40。公众号 v38／v39 和 Codex 对账预览版的 v38 均可升级。守护进程通过表结构区分两个 v38，并在事务内补齐所缺迁移。原财务关联、补拉进度和快照保留。文件数据库在迁移前会生成备份。

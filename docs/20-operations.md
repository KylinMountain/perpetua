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
### 跨平台草稿（知乎、掘金、小红书长文）

公众号排版、发布主机、草稿箱与发表确认保持不变。运营部 → 已交付的稿件 → 选择「存到掘金草稿」「存到知乎草稿」或「存到小红书长文草稿」，核对版本、渠道和标题后确认。它们共享这篇稿件，不新开写稿工单；也可以让秘书先定位「刚写好的那篇」，只有指代不清才需要选稿。小红书接的是已开通的长文模式，不会另做笔记图卡；确认框会展示该渠道的缩短标题。

在运行 Perpetua daemon 的同一台 Mac 上，用自己的专用 Chrome/Edge 配置登录目标账号、安装并配对 [Wechatsync 扩展](https://github.com/wechatsync/Wechatsync)，并给 daemon 配置 `PERPETUA_WECHATSYNC_BIN`，指向已安装、经过审核的 `@wechatsync/cli` 1.2.0 可执行文件的绝对路径。不自动安装扩展或 CLI，不把浏览器凭证交给秘书或写稿 agent，边界见 [ADR 010](adr/010-channel-drafts-through-wechatsync.md)。当前使用浏览器登录的账号，切换账号前确认配置。未经配置就不显示同步按钮。Wechatsync 是单独安装的 GPL-3.0 外部工具，仓库不复制它的实现。扩展和 CLI 必须实际识别并支持三个渠道。小红书适配器不在公开仓库的主源码内，使用项目发布且已启用长文的扩展构建。小红书账号没有长文入口时，不降级为公开发笔记。

每次确认只调用一个渠道，绑定 Markdown、标题和本地图片内容；回执独立存储。标题取 front matter 的 `title`，否则取代码块之外的第一个 `#` 标题，去掉 Markdown 标记。配图只打包稿件目录里的图片（png、jpg、gif、webp、svg、bmp），文件名含空格、括号或带图片标题时会改成安全名；HTTP(S) 和 data 图片原样交给 Wechatsync。代码块里的图片写法保持原文、不上传，但它若指向本机稿件目录外真实存在的图片，会拒绝同步，因为 CLI 会把那个文件传上去。正文里引用的配图不存在时，提示会写出是哪一张。同步要几分钟，期间稿件页显示「正在存到…草稿」，不再给出同步或核对按钮。同内容重复确认返回同一回执。只有明确的草稿回执才显示成功；发送后网络中断或缺回执，保留为待核对，不自动重发。确认扩展的同步已结束，再去创作中心检查；在稿件页登记「确认已存」或「确认未存」。后者只解锁，由你重新确认才会再存。CLI 报了本地图片上传失败时，即使草稿已存也会标记「配图需核对」。回执无草稿链接时请去平台创作中心查看。草稿动作不改变公众号状态，也不把工单标为已发表。已存稿件的新内容会独立建草稿，不覆盖在网页端改过的旧稿。

验收：用已公开、含本地图片与代码块的测试稿，三个渠道分别确认并核对平台草稿箱；重复确认不多一条；断开浏览器确认不误报，模拟响应丢失确认不重发。仓库测试使用本机 CLI 替身，不等同于真实账号验收。

## Measurement Commitment
每次确认 published 或活动实际发生，按配置窗口（例如24h/72h/7d，非统一强制值）及 metricVersion 建立普通 Commitment subtype+MeasurementSpec，唯一键 subject/window/metricVersion。确认回执、承诺及唤醒同事务（13）。窗口结束是最早可采集时间，Commitment 的 dueAt 是兑现期限，retryDeadline 是自动补测期限，三者按此顺序冻结。到期未验收即显示 overdue，允许在 retryDeadline 前继续受控补测。超过补测期限时报告缺口，等待新数据事件或 Owner 裁决。通过冻结标准才可标 fulfilled，Owner 可明确 waive/cancel。已 fulfilled 的历史承诺遇到平台修订时追加 Outcome/report 更正，必要时创建有依据的重评承诺。活动取消后保留已发生的发布和测量义务。
## Channel Adapter
capabilities/health/readMetrics/readFeedback/preparePublication/publish/reconcilePublication；可选 update/withdraw/spend/reconcileSpend。读写凭据分离，优先官方 API/授权导出，unsupported 返回明确错误；不绕过平台规则。外部写操作走可信 Broker，禁止刷量、垃圾推广或虚假身份。低表现先核对数据质量、基线、曝光/点击/来源，不能仅凭低阅读断言具体原因；提出可证伪假设，低成本实验、记录结论与局限，反馈产品。

公众号读侧采用 `getarticletotaldetail` 的文章 ID 和发布日期，每次请求一天。逐日记录覆盖从发表至统计日的累计区间，阅读人数、点赞、分享、留言和收藏等保留官方口径。Owner 可调度指定日期范围的后台补拉，快照与进度同事务，重启从首个未完成日期继续。诊断通过同账号先期文章及 Owner 提供的受众证据比较同龄累计阅读人数，记录缺失、延迟和未成熟窗口。真实账号验收及滚动追加日期仍待受控试点。[官方统计口径](https://developers.weixin.qq.com/doc/subscription/api/wedata/news/api_getarticletotaldetail.html)

集成构建使用 v40。公众号 v38／v39 和 Codex 对账预览版的 v38 均可升级。守护进程通过表结构区分两个 v38，并在事务内补齐所缺迁移。原财务关联、补拉进度和快照保留。文件数据库在迁移前会生成备份。
\n公众号更新明确返回 40007 后暂停该账号和原媒体 ID 的更新，保留旧回执。请在公众号后台核对原草稿及封面素材。可用模拟发布主机让 draft/update 返回 40007，再次办理时核对远端调用次数与阻塞汇报。秘书汇报上传成功时按稿单核对当前版本、账号和媒体回执，无法定位时请提供稿单号。\n
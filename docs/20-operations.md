# 20 Operations — 宣传、内容、社区与增长

## 运营不是发布机器人
Operations 的长期责任是依据 Charter 改善用户采用、传播、反馈及业务结果。每个运营动作必须说明目标、目标受众、渠道、价值依据、成本、风险、验收与后续测量窗口。研发交付是运营输入，用户反馈和增长结果是产品输入。

## 经营闭环
Observe → Diagnose → Hypothesize → Experiment/Plan → Govern → Execute → Measure → Review → Continue/Wait。
观察指标与历史基线；定位差距；区分事实、假设、缺失数据；提出候选行动和实验；经 Governance/Resource Broker 裁决；执行；在成熟窗口采集指标；分析效果和局限；沉淀经验、反馈产品或等待。每个 published 内容/活动必须生成持久 Measurement Commitment，包含窗口、指标版本、数据来源、nextReviewAt、责任和缺失处理。发布失败或未知不能生成虚假成功；先 reconcile。数据延迟时退避，不空转。

## 项目运营模板
| 类型 | 常见目标 | 候选指标（依平台可用性） | 行动 |
|---|---|---|---|
| 开源 | 真实采用、贡献与社区健康 | 唯一访客、clone、下载、活跃贡献者、Stars | README/Demo、release notes、技术社区宣传、反馈整理 |
| 公众号 | 有价值内容传播与关注 | 曝光、阅读、分享、关注、来源 | 选题研究、草稿、审核、发布、历史同类对比 |
| 自媒体 | 目标受众触达与互动 | 展示、点击、完播、互动、关注 | 内容系列、渠道适配、受众实验 |
| 小游戏 | 获客、留存和体验 | UV、激活、D1/D7、退出关卡、广告收入 | 流量分析、难度实验、产品反馈 |
| SaaS | 激活、采用、持续价值 | 注册、活跃、转化、留存、流失、收入 | onboarding、用户研究、产品迭代 |

指标不是保证可访问的数据；由 Channel capabilities 和 Metric Registry 决定。Stars、阅读、下载可能是代理指标，不能直接等同真实用户。项目可设非增长目标，如社区质量或技术维护。

## Content Lifecycle
Idea → Draft → Review → Approved → Scheduled → Publishing → Published / Unknown / Failed → Observing → Reviewed。ContentItem 版本不可变，批准绑定账号、渠道、内容 hash、范围、时间；修改须重新裁决。发布前校验账号状态、策略、资源与审批；记录 publication intent；外部回执后记录 externalId/url、版本、时间；未知通过平台读取核对，禁止盲目重发。撤回/编辑是新的受治理动作。复盘状态属于测量承诺/活动，不覆盖发布事实。

## Campaign
Campaign 包含目标、受众、渠道、素材、活动窗口、预算、主要指标、护栏、测量计划。免费推广仍受频率和账号限制；付费推广单独预算与授权。渠道适配生成草稿和建议，不承诺自动发布。遵循社区规则、平台服务条款与内容版权；禁止刷量、垃圾信息、虚假背书、伪装真实用户及未经同意收集个人信息。社区回复可按授权模板处理，敏感投诉或承诺升级人工。

## Channel Adapter
capabilities(), health(), readMetrics(query,cursor), readFeedback(query,cursor), preparePublication(contentRevision), publish(authorizedIntent), reconcilePublication(intentId), optional update/withdraw/spend/reconcileSpend。读写凭据隔离；接口不支持时返回 unsupported，不模拟成功。优先官方 API、授权导出；人工发布包保留内容 hash 和 Owner 回执。真实平台能力须逐个固定版本验证。账号会话不等于自动授权。

## 低表现处理实例
一篇文章发布后 72 小时阅读低于历史基线。先检查数据是否成熟、历史比较是否同口径、是否可获取曝光与来源；若只有阅读量，无法区分曝光不足和点击/内容问题。提出多个可证伪假设，选择成本低且合规的实验（例如下一篇同主题文章改变一个标题变量），预先定义观察窗口。若数据量不足，结论为 inconclusive，不自动增加投放。下一轮将有效经验与限制写入 Memory。

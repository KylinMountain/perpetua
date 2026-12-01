# 21 业务指标与实验
MetricDefinition: key/version、意义、unit、分子分母、aggregation、window/timezone、dimensions、来源、可比条件、数据延迟与修订规则。分母零则 undefined；累计与增量分开，不叠加重叠用户。
MetricSubjectRef={kind: project|channel|publication|campaign|experiment|service|release, id, projectId}；跨主体聚合必须明确关系与去重口径。MetricObservation: definitionVersion, subjectRef, account, windowStart/end, dimensions, value|unknown, sampleSize?, observedAt, sourceRevision, evidenceRef, quality. 唯一 key 含主体与 revision；更正追加 supersedes，当前读模型选有效最新 revision 而非重复累加。unknown/not_available/not_mature/zero 区分。原始来源依隐私保留。
Baseline 冻结样本、窗口、统计量、样本量、可比条件、异常处理。优先同口径/渠道/受众/发布后年龄；确定性 SQL 计算差值、基线非零的相对差、中位数、趋势、阈值，模型解释及提出假设，不创造数据。自然波动、选择偏差、平台/季节变化与低样本注明。
ExperimentProposal: hypothesis, evidence, goal/subject, primary metricVersion, baseline, meaningful change, allocation unit, control, window, sample requirement, guardrails, cost, stop rules, risk, owner。开始前冻结设计与分析规则，改动新版本经裁决。随机对照优先可行合规，否则匹配、前后或观察，明确归因限制；禁止选择性报告/无效重复检验。护栏触发停止新增操作、核对在途，回滚须授权。结论 improved/no_effect/harmful/inconclusive，记录效应、不确定区间（适用时）、数据质量、实际成本、限制；样本不足/未成熟不编造显著性。独立复算。业务 Outcome 绑定目标、subject、窗口、证据、归因等级 observational/quasi_experimental/randomized；自然增长不自动归功运营。修订追加 Outcome 与报告更正。实验记录失败与无结论，经验按 12 验证。

本机模拟发布实验冻结目标版本、章程、假设及证据、截止、发布上限和一个指定的 `fixture.receipts.v1` 窗口。每次发布仍需要独立审批。指定窗口的已知零会触发停止。开启 `stopOnUnknown` 时，明确未知或补测期限过去仍缺读数也触发停止。设置、纠正读数、停止及撤销未启动预留都可追溯。已启动行为继续核对，已发生的发布仍生成测量承诺。停止终态保持，指标回升保留为新证据。现阶段报告记录护栏及在途数量，效果估计和真实渠道试验按后续验收推进。

停止后可按实验锁定的窗口复算观察报告。报告区分已知零、已知正数、回执待核对、窗口未成熟、补测中、关闭和缺失，列明使用的读数版本及费用状态。该模拟设计没有可比对照组，结论保持 `inconclusive`，归因标记为 `observational`。Owner 可在迟到回执或指标更正后重新复算，已有报告保留原值。

低阅读量诊断使用同项目、同渠道、同受众、相同发布后窗口长度的早期发布作为基线，至少需要两个已知阅读样本。阅读和曝光以中位数比较。点击率按各独立发布的点击和曝光总量比较，零曝光时保留证据缺口。曝光较少或点击率较低只形成待验证的假设与候选实验，后续仍走显式实验审批。Owner 登记的读数与诊断版本分别保留，渠道自动采集和实际对照试验仍待验收。

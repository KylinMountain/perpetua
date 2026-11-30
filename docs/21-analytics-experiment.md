# 21 Analytics & Experiment — 业务数据、效果评估与实验治理

## Metric Registry
MetricDefinition: metricId/version、业务含义、单位、数据类型、分子分母、聚合规则、时间窗口/时区、维度、来源、可比较条件、数据延迟、缺失及修订策略。百分比必须有明确分母；分母为零则 undefined。累计量与窗口增量分开；不能将不同平台或重叠用户简单相加。
MetricObservation: definitionVersion、account/project、windowStart/end、dimensions、value or unknown、sampleSize（若可用）、observedAt、sourceRevision、quality flags、evidenceRef/hash。原始数据按隐私与保留策略保存；派生数据可重算。去重使用账号、指标版本、窗口、维度和源 revision；修订追加并指向旧值，迟到数据触发必要重评。unknown、not_available、not_mature、zero 分别表示。

## 基线与诊断
优先比较同指标版本、相同渠道、同类受众与相同发布后年龄的历史样本。Baseline 记录样本选择、窗口、统计量、样本量、异常处理及局限。首版使用可重复的 SQL/确定性计算：绝对差、相对差（基线非零）、滚动中位数、趋势和预设阈值；模型用于解释和提出假设，不生成原始指标或代替计算。季节性、平台变化、样本偏差、延迟和外部事件均需注明。数据不足不判定具体低流量原因。

## Experiment Protocol
ExperimentProposal 包含 goalId、hypothesis、evidenceIds、主要指标版本、基线、最小有意义变化、分配单位、对照方案、观察窗口、样本要求、guardrails、预算、停止条件、预期风险、负责人。设计和分析规则在开始前冻结；修改产生新版本并经裁决。优先随机对照（可行且合规），否则采用匹配对照、前后比较或探索观察并明确归因限制。避免重复检验、选择性报告和同时更改多变量后声称单变量因果。样本量不足或窗口未成熟则 inconclusive；不得虚构显著性。
实验状态 proposed→authorized→running→observing→analyzing→concluded/stopped。Guardrail 触发时停止新增行为，记录在途资源并恢复/回滚可逆变更（须授权）。分析结论 improved/no_effect/harmful/inconclusive，记录效应值、适用时的不确定区间、数据质量、实际成本和局限。独立 verifier 复算指标；模型建议与确定性结果分栏。所有失败、无结论和提前停止实验均保存。
## 业务成果
Output 是可验证产物与动作回执；BusinessOutcome 是目标关联的指标变化及证据、归因等级（observational/quasi_experimental/randomized 等）、不确定性与成本。只有符合冻结标准才可确认目标贡献；自然增长不自动归功于运营。复盘提出下一轮行动、产品反馈或等待，经验候选须经验证后进入 Procedural Memory。
## 运营报告契约
每个报告包含项目/目标、窗口、指标值与定义、基线及差距、质量/更新时间、已交付内容、活动支出、实验结论与限制、用户反馈、后续承诺和必要 Owner 决策。未知数据明确呈现；同一异常按 Attention policy 聚合。支持查询原始证据和重算路径。
## 测试
合成数据覆盖累计/增量、零分母、缺失值、重复、晚到、修订、跨时区、不同口径、低样本、护栏触发、无结论、归因错误与跨项目隐私。真实数据验证需合法授权与来源可追溯；不以模拟数据证明实际渠道有效。

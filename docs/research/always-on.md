# P0.3 Always-On 架构调研

[Anthropic 的 Always-On 指南](https://claude.com/resources/articles/building-always-on-agents)用持久 inbox、timer、memory、permission 和 outbox 将长驻服务和短时执行拆开。[长任务 Harness 文章](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents)用进度记录、版本历史与可独立核验的验收项，让后续会话可以接手。

| 机制 | Perpetual 的落地和验证 |
|---|---|
| Inbox | 同一个 source/event ID 重投幂等；若内容冲突，拒绝冲突写入。 |
| Timer | 存储绝对期限和 occurrence ID；重启后处理到期任务，周期调度按明确的补偿规则推进。 |
| Memory | 从目标、决定、证据和最近运行生成有限上下文；跨会话摘要不授予权限。 |
| Permission | 授权决定和预算写入 SQLite；每次启动前验证策略版本及授权有效期。 |
| Outbox | 状态提交与记录同事务，按 cursor 读取；外部副作用只有在目标支持幂等时自动重试。 |
| Handoff | 用持久的任务版本、dispatch ID 和验收结果交接，模型的结束声明不能直接完成任务。 |

第一阶段先建立重启恢复和可核验的输出；后续再评估持久记忆生成与通知合并。研究结论的运行证明分别记录在对应里程碑。

# 02 外部源码参考与复用论证
以产品愿景为第一约束，外部成熟源码为机制选择依据；不以 Perpetua 当前实现为设计输入。E0 候选；E1 静态文件/函数；E2 可复现实验；E3 本项目契约测试。复用前须固定 SHA、LICENSE/NOTICE、依赖、隔离风险、E2/E3；无证据不宣称能力。架构决策记录问题、候选、源码路径/调用链、限制、选择和测试。
| 项目 | 证据与参考方向 |
|---|---|
| [DSH](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/8c32a9dc5d72c033816c6a8110b37f40cf94fba4) | E1：src/core/{engine,intake,evals,tickets,ports}.ts、src/app/{effects,store}.ts、src/executor/dsh.ts；事务、去重、授权分离、持久副作用、ticket/session 分离。trigger-centric 模型、Cordis 生命周期、恢复提示不作为权威治理。 |
| [Paperclip](https://github.com/paperclipai/paperclip/tree/629281b1e8a4bae014d682a99aa6cd790508414d) | 部分 E1：server/src/services/budget-reservations.ts 中 recheckRunBudgetReservationInTransaction，budget-admission-controls.ts，packages/adapters/{codex-local,claude-local}/src/server/execute.ts。借鉴预算最终门禁、评估解析/错误分类复用；整套 adapter 耦合大。完整 heartbeat 链待核验。 |
| [Multica](https://github.com/multica-ai/multica) | E0：daemon、协作、远程执行；待固定版本/实际函数/许可。 |
| [Orca](https://orca.dev/docs/cli/orchestration) | E0：定位源码、编排、工作区、dispatch；待核验。 |
| [Octop](https://github.com/TencentCloud/Octop) | E0：ACP、always-on、渠道、记忆；待固定版本/实际函数/许可。 |
Anthropic Always-On 文章为非源码候选，待核验原文。历史 research/ 保存研究线索，不证明运行能力。DSH 原生优先，基础设施择优复用，责任/成果/组合/注意力治理自主设计。本次收敛不新增源码证据、不复制代码；未完成外部论证仍开放，SDK、协议、安全和许可证不得以文档替代验证。

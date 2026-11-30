# 外部工程源码参考规范

产品愿景是第一约束，外部成熟工程是机制与实现选择的参考基准，Perpetua 当前业务代码不参与设计推导。

| 项目 | 研究方向 | 当前证据 |
|---|---|---|
| [DSH Super Agent](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/8c32a9dc5d72c033816c6a8110b37f40cf94fba4) | Intake、Eval、Mandate、Session、Bundle、持久副作用 | 已有部分静态审计，见 research/dsh.md |
| [Paperclip](https://github.com/paperclipai/paperclip/tree/629281b1e8a4bae014d682a99aa6cd790508414d) | 项目、预算、Adapter、Heartbeat | 已读取部分源码；完整调用链及复用验证待核验 |
| [Multica](https://github.com/multica-ai/multica) | Daemon、协作、远程执行 | 待固定版本与许可证核验 |
| [Orca](https://orca.dev/docs/cli/orchestration) | 编排、Dispatch、工作空间隔离 | 待定位源码、固定版本与许可证核验 |
| [Octop](https://github.com/TencentCloud/Octop) | Always-on、ACP、渠道、记忆 | 待固定版本与许可证核验 |

每个架构决策必须明确问题、候选方案、固定源码 SHA 与路径、已验证行为、局限、依赖、许可证、取舍、复用或自研结论、测试计划。DSH 优先原生集成但不绑定核心生命周期；底层通用机制择优复用；经营责任、目标贡献、组合资源和注意力治理由自身产品需求驱动。没有源码证据则标为假设，不得以 README 推断实现细节。任何引入代码须经许可证审查并记录来源。

历史研究在 research/ 中保留；研究记录不是新规范的替代品。

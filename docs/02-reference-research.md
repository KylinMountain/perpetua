# 参考工程研究

以下为前期公开资料研究形成的候选方向，尚未锁定 SHA、逐函数审计或运行验证。

| 来源 | 候选研究对象 | 下一步 |
|---|---|---|
| [DSH Super Agent](https://github.com/deepseek-ai/dsh-superagent-prototype) | Trigger、Gate、Mandate、Ticket、Session、Bundle | 追踪事件到执行调用链，验证独立 daemon 集成 |
| [Paperclip](https://github.com/paperclipai/paperclip) | Adapter、Heartbeat、Budget | 审计依赖与成本统计、抽取实验 |
| [Multica](https://github.com/multica-ai/multica) | Daemon、远程执行 | 仅设计参考，禁止直接迁移直到授权核验 |
| [Orca](https://orca.dev/docs/cli/orchestration) | Task/Dispatch、工作区 | 核验源码位置与许可证 |
| [Octop](https://github.com/TencentCloud/Octop) | ACP、消息渠道、记忆 | 验证协议及耦合 |

每次审计记录仓库、SHA、文件、调用链、依赖、测试结果、许可与复用结论。没有实测不得标为已验证。

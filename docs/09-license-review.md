# 09 许可证审查

本轮核对五个固定版本的根许可证。版本与相关源码见[外部工程源码参考规范](02-reference-research.md)。

| 项目 | 根许可证 | 当前复用决定 |
|---|---|---|
| DSH Super Agent | MIT，DeepSeek Harness Team，2026。[许可证](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/LICENSE) | 优先验证 SDK 原生接入。运行时和业务状态独立实现。依赖、版本及通知义务按选定的包审查 |
| Paperclip | MIT，Paperclip AI，2025。[许可证](https://github.com/paperclipai/paperclip/blob/629281b1e8a4bae014d682a99aa6cd790508414d/LICENSE) | 参考机制，独立实现 SQLite 准入和预算账本 |
| Multica | Multica License，含 Apache-2.0 文本和额外条件。[许可证](https://github.com/multica-ai/multica/blob/cdd784abad7ceb1bd26be07998358fb58266fb4a/LICENSE) | 只参考机制。额外条件涉及第三方托管、商业嵌入和 UI 品牌保留。`server/ee/`、`packages/ee/` 适用各自商业许可证 |
| Orca | MIT，Lovecast Inc.，2026。[许可证](https://github.com/stablyai/orca/blob/88fe7610f3add0ed253cbc30a3c80f03c50fb19e/LICENSE) | 只参考 Dispatch、工作区和核对机制。当前无源码引入 |
| Octop | MIT，Octop，2026。[许可证](https://github.com/TencentCloud/Octop/blob/3935f8438b3d9c0e7eb5c690516e52e3d97cd1fe/LICENSE) | 只参考后台服务、渠道、ACP 和知识检索。底层 `octop-harness` 与相关后端作为独立依赖审查 |

引入代码前登记仓库 URL、SHA、路径、版权、原许可证、修改、依赖及结论。检查所选文件、包、资产及依赖树中的单独条款，保留必要声明和通知。Perpetua 采用混合许可：核心及其他文件适用 [MIT](../LICENSE)，内容创作相关的指定文件适用[商业许可](../LICENSE-COMMERCIAL.md)。这些选型记录仅引用第三方源码。实际引入范围以依赖清单及代码变更为准。

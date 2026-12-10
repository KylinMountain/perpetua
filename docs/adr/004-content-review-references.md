# ADR 004 审稿材料改为按路径引用

状态：已采纳，2026-12-08 首版实现（PP-00009）。原记录格式仍有效；下面的补充决定替代原有的模型文件访问方式。

## 背景

独立审稿原先在冻结时把正文、排版 HTML 和 sources/ 来源正文全部复制进 `snapshot_json`，并给单文件
256KB、整包 768KB、HTML 16MB 等上限。2026-12-07 一篇正文只有 14KB 的稿子，因为 sources/ 里四份网页
原件共约 850KB，整包超过 768KB，审稿还没开始就被拒绝。审稿人需要的是可核验的材料版本，不是材料的第二份
副本；把大文件塞进提示词也浪费上下文。

## 决定 1：冻结的是引用清单，不是内容副本

`freezeContent` 只登记材料的位置和校验值，不把文件正文写进冻结包。格式（`version: 2`）：

```json
{
  "version": 2,
  "title": "标题",
  "topic": { "title": "选题", "angle": "角度", "urls": [] },
  "standards": { "version": 2, "report": "..." },
  "standardsDigest": "<64 位十六进制>",
  "access": {
    "root": "/abs/drafts/2026-12-08-draft-xxxx",
    "mode": "read_only",
    "instruction": "按绝对路径读取；不写入、不移动、不删除；root 之外不属于本次材料。"
  },
  "markdown": {
    "path": "final.md",
    "absolutePath": "/abs/drafts/.../final.md",
    "digest": "<64 位十六进制>", "size": 14231, "mtimeMs": 1796...
  },
  "html": null,
  "sources": [
    { "id": "source-1", "path": "sources/tc.html", "absolutePath": "/abs/.../sources/tc.html",
      "digest": "<64 位十六进制>", "size": 247808, "mtimeMs": 1796... }
  ],
  "uploadDigest": null,
  "packageDigest": "sha256:..."
}
```

- `path` 是相对稿件目录的路径，便于旧代码和汇报引用；`absolutePath` 是审稿人实际读取的位置。
- `access.root` 是稿件目录的绝对路径，`mode` 固定为 `read_only`：审稿人只读，不改稿、不发布。
- `sources/` 的遍历规则、32 份文本上限和 4 层深度上限保持不变；被删除的是按字节数拒绝审稿的上限。
- `packageDigest` 对「引用 + 校验值」做哈希（不含 `mtimeMs` 和 `packageDigest` 自身）。内容相同但只被
  `touch` 过时，版本不变；内容、尺寸或引用路径变化时，版本变化。

## 决定 2：校验值何时记录、何时复核

- **冻结时**：对每份被引用文件流式计算 sha256，同时记录 size 和 mtime。读取前后各取一次 stat，读取期间
  文件发生变化就报 `changed_while_reading`，不把半份内容当成一份。
- **审稿开始前**：再次检查所有引用文件仍存在、是普通文件（不是符号链接）、仍在 `access.root` 内，并且
  size/digest 与冻结时一致。不一致则本次审稿不启动，记录 `frozen_material_changed_before_review`。
- **审稿结束后**：同样复核一次。审稿期间任何被引用文件被改动、被删除或被替换，本次审稿作废，记录
  `draft_changed_during_review` 和具体路径，不把新内容当作旧版本审。
- `mtime` 只作取证记录；内容是否相同以 size + sha256 为准。这样 `touch` 不会误伤，内容改动不会漏掉。
- 审稿人所在项目目录原有的 DSH 改动检查保留，引用清单校验是额外的、针对被引用文件的检查。

## 决定 3：失败与重试

- 冻结时文件缺失、不是普通文件、越出稿件目录：`ReviewMaterialError`，审稿请求返回明确原因；修好文件后
  重新发起。
- 开始前校验失败：审稿记录置 `unknown`，任务置 `blocked`，汇报说明哪个文件变了；重新发起审稿会冻结
  新版本并新建审稿记录。
- 结束后校验失败：审稿记录置 `unknown`，任务置 `blocked`，报告不落 `passed`。重新发起审稿按新版本
  重审，旧报告不会被当作当前版本的证据。
- 报告本身仍要求 `packageDigest` 与冻结包一致；审稿记录、汇报和上传审批继续用同一个 `package_digest`
  识别「审的是哪一版」。

## 决定 4：兼容旧记录

- 数据库表 `content_reviews` 不改；旧记录里的 `snapshot_json` 仍按 `version: 1` 的原文内嵌格式读取，
  `result_json` 继续可展示。
- `parseContentReview` 只依赖 `packageDigest`，因此旧包、旧报告仍能解析；对旧稿重新审稿时冻结的是新
  的 `version: 2` 引用包，`packageDigest` 与旧包不同，会新建一条审稿记录并在汇报里给出新的版本摘要，
  不会把旧报告冒充新版本。
- `unchangedSinceReview` 同时支持旧包的 `markdown.text` 和新包的 `markdown.digest`。

## 必测约束

1. 正文 14KB、来源 850KB 的包能正常冻结，冻结包里没有来源正文，只有路径和校验值。
2. 来源总量超过 1MB 时能正常发起审稿并完成。
3. 审稿期间修改 sources/ 中被引用的文件，审稿被识别为改动并置 blocked，不落 passed。
4. 审稿期间删除或替换引用文件同样失败，并指出路径。
5. 普通小稿行为不变：仍要求 sources/、仍生成同样的报告、仍走原来的上传决定。
6. 旧 `version: 1` 记录仍可读；旧稿重新审稿会按新版本重新冻结并新建记录。
7. 超大的 final.md / final.wx.html 只被引用，不再因为字节数被拒绝。

## 补充决定：保存引用，不授权模型读取文件

- 冻结记录仍保存原路径、尺寸、整文件 SHA-256 和版本。服务从同一份校验后的字节构造新调用的文字包。HTML 信源只给文字；实体解码后重新排除嵌套标记和媒体。文本或 Markdown 文件夹带整段网页标记时不当作纯文字证据；JSON 只投递可识别的正文与必要来源字段，实验室与研发交接继续可核对。图片数据、归属信息或纯链接不能代替来源正文。审批仍绑定原有摘要。清理规则不能鉴定无标记的普通文字来自网页还是手工复制，请仅把真正的证据放入 sources/。
- 复用现有岗位选择、额度账本、审稿记录与回执，不新增 HTTP 服务。审稿人和其他员工一样工作：加载老板选定的审稿 skill，可读文件、查公开资料、多轮完成，不限制工具和轮数。Claude Code 审稿仍用专用付费密钥、独立空目录且不续接会话；老板的 skills 目录挂进隔离配置供其加载。只采纳绑定本次审稿和冻结版本的成功回执。（2026-12-10 老板决定）
- 官方 [DSH CLI 说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/reference/README.md) 中的只读权限不限制读文件。仓库既有 DSH text adapter 是指定版本、macOS sandbox、loopback fixture provider 三重限定，不等于当前 Desktop 账号已获得同等能力。DSH/Codex 新审稿等待安全工具选择，不自动换账号或模型。历史审稿的精确回执不因此重跑。
- 引用仍可冻结大文件；新调用的单文件上限 8 MiB，审阅正文与信源清理后总量上限 512 KiB；超限须先保留可核对的来源摘录，不静默截断。原始证据图需要显式授权及受限适配器，目前未开放。正式开放 DSH 新审稿前，需验证实际模型输入和工具限制。

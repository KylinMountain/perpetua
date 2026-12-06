# PP-00005 审稿与写稿 skill：最高优先级「钩子」规则

本目录装的是两处 skill 的补丁文件（unified diff），等应用到本机 skill 目录后再删除或关闭本 PR。

## 背景

老板原话：「关于审稿的 skill，一定要把刚才这个给它加进去，而且一定要是标重点的加进去，这是最重要的规则。如果行文没有这个逻辑，没有这个钩子，用户看了不想看，那我觉得没有意义。审稿的时候一定也要加上这些，不论写的时候还是审稿的时候都要加上。」

改前的两处 skill 只有软说法：审稿 skill 里是「先判断读者看完开头最想追问什么，找正文首次给出具体答案的位置」和「先判断全文靠什么往前走」，没有最高优先级的硬规则；写稿 skill 里已有原句「先写下读者看完开头最想追问的那句话，再用它决定下一节放什么」，但只埋在阶段 3 的一段里。

## 改动

一、`~/.agents/skills/wechat-editorial-review/SKILL.md`（软链接到 `integrations/wechat-editorial-review/`，被 `.git/info/exclude` 排除，不进仓库）

- 在开头两段之后、「审稿顺序」之前新增一节 **「最重要的一条：钩子」**，加粗写清：审稿第一件事是写下读者看完开头最想追问的那句话，再用这句话核对后面每一节有没有接住、有没有把答案往前推；全文没有钩子、读者读完开头不想往下看，是这篇稿子最重要的问题，优先于其他所有意见，结构判断从这里开始。
- 「审稿顺序」的第一句改成先写这句钩子，再写结构判断和逐节表。
- 「标题与开头」不再另起一个问题，改为用已写下的那句钩子当尺子，并问答案第一次出现在第几节。
- 「叙事主线」里的「读者的一个问题」明确成那句钩子里的问题；补一句：钩子立在开头、后面没有一节接住时，先按「最重要的一条」提出来再谈重排。
- 「审稿意见」要求报告开头先写下那句钩子，再给写作思路。

二、`~/.agents/skills/wechat-news-writer/SKILL.md`（真实目录，不在仓库里）

- 阶段 3 原有的加粗原句「先写下读者看完开头最想追问的那句话，再用它决定下一节放什么」保留不动，紧跟着补一句：这是全文最高优先级的结构规矩，审稿 skill 用同一条，读者读完开头不想往下看这篇稿子就没有意义。

两处都只动这条规则，`references/`、排版和其他规则未改。

## 为什么放在这个位置

审稿 skill 的「审稿顺序」是流程入口，「读者视角」是结构判断的主体。钩子规则比这两者都靠前，所以单列一节放在流程入口之前：读 skill 的人先看到它，再进入两遍读稿的流程；后面「标题与开头」「叙事主线」两节引用同一句话，不再各自判断一次，避免出现两套标准。写稿 skill 放在阶段 3「提纲」，因为那是第一次需要决定「下一节写什么」的地方，写和审用的是同一句话。

## 怎么应用

```sh
cd <仓库根>
patch --forward ~/.agents/skills/wechat-editorial-review/SKILL.md \
  < docs/tickets/PP-00005-hook-rule/wechat-editorial-review.SKILL.md.patch
patch --forward ~/.agents/skills/wechat-news-writer/SKILL.md \
  < docs/tickets/PP-00005-hook-rule/wechat-news-writer.SKILL.md.patch
```

两个补丁都已用 `patch --dry-run` 对本机当前文件验证过，可干净应用。

## 为什么这里只是补丁

本会话是无人值守的 DSH 运行，文件沙箱是 workspace-write，写 `~/.agents/skills/` 会被拒（`Operation not permitted`）；升级权限要等人工批准，而无人值守运行用的是 `--approval-policy never`（见 `src/core/agents.ts:76`），批准请求等不到回应。所以改动以补丁形式进仓库供审阅，应用需要老板动手，或在有人值守、可以批 danger-full-access 的会话里跑一次。

skill 本身按项目约定不进仓库（`.git/info/exclude` 里写明 local skill assets never commit），所以这次没有代码改动，仓库里只多了本目录。

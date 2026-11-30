# 运行手册

## 无模型示例

在仓库执行以下命令。示例使用新建工作目录，并在 `proof.txt` 写入预定内容。

```sh
pnpm install --frozen-lockfile
pnpm build
perpetual_demo=$(mktemp -d)
mkdir "$perpetual_demo/work"
export PERPETUAL_DB="$perpetual_demo/state.sqlite"
node dist/cli.js project add demo "$perpetual_demo/work" 10
cat >"$perpetual_demo/task.json" <<'JSON'
{
  "id": "demo-1",
  "projectId": "demo",
  "goal": "验证任务执行与证据记录",
  "prompt": "hello",
  "evidencePath": "proof.txt",
  "expectedSha256": "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
  "adapter": "fake",
  "reserveUnits": 0
}
JSON
node dist/cli.js submit user demo-event "$perpetual_demo/task.json"
node dist/cli.js authorize demo-1 300
node dist/cli.js run-once
node dist/cli.js report
node dist/cli.js events
```

任务应进入 `completed`，审计里有 `dispatch.finished` 和证据摘要。日常运行使用 `daemon` 持续领取任务。

## 计划、预算和恢复

- `plan SOURCE EVENT_ID PLAN_JSON` 接收同一项目和目标的任务数组。每条任务可包含 `after`，依赖项须先在数组中出现。分别授权后，worker 仅在依赖完成且 `dueAt` 已到（Unix 毫秒）时领取任务。
- 注册项目时设项目预算。可用 `portfolio-budget UNITS` 再限制所有项目的合计。单位由操作者约定。Fake 的实际用量为 0，真实 adapter 的消费未与提供方账单同步，已退出的运行按预留额保守记账。真实支出的硬上限由提供方或执行器设置。
- `PERPETUAL_WORKERS` 默认为 1，范围 1–16。对于指向同一个规范化工作路径的项目，同一时刻只允许一个运行持有该路径。请为并行项目使用彼此独立的工作区。
- `project pause ID` 会撤销现有授权版本，请求停止正在运行的任务。恢复后逐项重新授权。运行时中断、丢失 lease 或执行状态不明的 dispatch 会保留预留和工作区占用。
- 大多数 adapter 会返回可查询的会话引用。核对外部进程、会话与工作区后，用 `reconcile DISPATCH_ID USED_UNITS NOTE` 记录已确认的终态和用量。要重试已结算的失败或取消任务，使用 `retry OLD_ID NEW_ID ADAPTER UNITS`，再另行授权。需要写到原证据路径时，先处理上一次留下的文件。
- `report-interval SECONDS` 启用组合报告，设为 0 关闭。结果写入审计流，从 `events AFTER_SEQUENCE` 分页读取。重启漏过多次触发时合并为一份报告。

证据须是工作区内的新建普通文件，父目录事先存在，最多 4 MiB。授权前固定相对路径和期望摘要。系统将结果写入同一事务中的状态及审计记录。工作区应由可信操作者管理，执行工具的文件和网络权限由各运行时的配置约束。

## 真实执行器

| 执行器 | 启用 | 运行要求 |
|---|---|---|
| DSH | `PERPETUAL_DSH_BIN` | 配置绝对可执行文件路径。已验证 `@deepseek-ai/dsh@0.2.1-alpha.2` 的 headless 入口和本地模拟提供方闭环。正式模型调用使用已配置的 DSH 凭据。 |
| Codex | `PERPETUAL_CODEX_BIN` | 官方 CLI 和有效凭据。采用 workspace-write 和非交互审批设置。 |
| Claude Code | `PERPETUAL_CLAUDE_BIN` | 官方 CLI 和有效凭据。采用 `dontAsk`，允许的工具由部署方配置。 |
| ACP | `PERPETUAL_ACP_BIN` | ACP v1 stdio 可执行文件，无参数。需要参数时使用操作者维护的启动脚本。客户端权限请求返回取消。 |

二进制路径由运行 daemon 的操作者配置，任务内容不用于选择命令或 shell 参数。没有启用对应 adapter 的任务会保持队列状态。

可选择运行真实 DSH 的离线集成测试。

```sh
PERPETUAL_TEST_DSH_BIN=/absolute/path/to/dsh pnpm test
```

测试会用临时 DSH 配置和本机模拟模型端点，调用真实 DSH 工具写入文件并核验。

## 安装、浏览器和远程运维

```sh
pnpm build
npm pack
npm install --global --prefix "$HOME/.local" ./perpetual-0.1.0.tgz
"$HOME/.local/bin/perpetual" --help
```

Linux 可将 [systemd 用户服务](../deploy/perpetual.service) 放在 `~/.config/systemd/user/`。在权限为 0600 的 `~/.config/perpetual/daemon.env` 中设置 `PERPETUAL_API_TOKEN` 和所需 adapter 环境变量，执行 `systemctl --user daemon-reload`、`systemctl --user enable --now perpetual`。系统需要用户服务会话，且服务的 PATH 中须有 Node 24+。升级时用相同步骤安装新版本，再重启服务。

手动运行 `perpetual daemon 4317` 也可启动 Web 面板。在浏览器打开 [本机面板](http://127.0.0.1:4317/)，输入至少 24 字符的访问令牌。面板展示项目预算、任务状态及执行器。独立 daemon 持有运行状态，关闭页面后仍继续处理任务。

远程通过 SSH 连接目标主机使用 CLI 管理。查看面板时使用 SSH 端口转发，例如 `ssh -N -L 4317:127.0.0.1:4317 your-host`。HTTP 服务只绑定回环接口，带令牌的状态 API 支持 `/api/report` 和 `/api/events?after=0`。

### 桌面壳

桌面端连接本机 4317 端口，先独立启动 daemon。在安装 [Tauri 先决条件](https://v2.tauri.app/start/prerequisites/) 后，从 `desktop/` 运行 `pnpm dlx @tauri-apps/cli@2.13.0 build --no-bundle`。桌面代码只创建窗口，没有原生命令权限。原生构建与安装验证状态见 [路线图](08-roadmap.md)。

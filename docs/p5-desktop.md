# P5 Web、桌面与远程运维

## 安装与旧内核运维

```sh
pnpm build
npm pack
npm install --global --prefix "$HOME/.local" ./perpetua-0.1.0.tgz
"$HOME/.local/bin/perpetua" --help
```

Linux 可将 [systemd 用户服务](../deploy/perpetua.service) 放在 `~/.config/systemd/user/`。在权限为 0600 的 `~/.config/perpetua/daemon.env` 中设置 `PERPETUA_API_TOKEN` 和所需 adapter 环境变量，执行 `systemctl --user daemon-reload`、`systemctl --user enable --now perpetua`。系统需要用户服务会话，且服务的 PATH 中须有 Node 24+。升级时用相同步骤安装新版本，再重启服务。

手动运行 `perpetua daemon 4317` 也可启动 Web 面板。在浏览器打开 [本机面板](http://127.0.0.1:4317/)，输入至少 24 字符的访问令牌。面板展示项目预算、任务状态及执行器，并按项目合并待批准、阻塞、失败与待核对项。独立 daemon 持有运行状态，关闭页面后仍继续处理任务。

远程通过 SSH 连接目标主机使用 CLI 管理。查看面板时使用 SSH 端口转发，例如 `ssh -N -L 4317:127.0.0.1:4317 your-host`。HTTP 服务只绑定回环接口，带令牌的状态 API 支持 `/api/report` 和 `/api/events?after=0`。

### 桌面壳

macOS 安装通用版 `.dmg` 后，直接打开 Perpetua。应用内带有 Node 24、编译好的 Employee daemon 和工作台资源。应用启动时在 127.0.0.1:7431 启动自带服务，并用数据目录中的 control-token 自动连接。令牌在首次启动时生成并一直沿用，本机集成可复用同一地址和令牌。若该端口已被占用，daemon 会在日志里指明是哪个地址被占，可给 daemon 和桌面进程设置同一个 `PERPETUA_CONTROL_PORT` 一起换端口。退出应用后，daemon 收到关闭通知并释放数据库锁。默认使用 `~/.perpetua/employee.sqlite`。Codex、Claude Code 或 DSH 仍由用户单独安装和登录，在工作台的「设置 → Agents」选用。

Windows 和 Linux 桌面窗口连接单独运行的 Employee daemon。先设置 `PERPETUA_CONTROL_TOKEN`，执行 `perpetua employee start`，再打开桌面窗口并输入令牌。默认地址为 `http://127.0.0.1:7431/`。使用自定义端口时，分别为 daemon 和桌面进程设置相同的 `PERPETUA_CONTROL_PORT`。在 macOS 上显式设置该变量也可连接一个已有 daemon。窗口导航限制在配置的本机来源。

构建 macOS 安装包时，在仓库根目录运行 `pnpm install --frozen-lockfile --ignore-scripts`、`rustup target add aarch64-apple-darwin x86_64-apple-darwin` 和 `node scripts/prepare-macos-daemon.mjs`。下载的 Node 按版本缓存在 `~/Library/Caches/perpetua/node/`（可用 `PERPETUA_NODE_CACHE` 改位置），校验和一致就不再重复下载。然后进入 `desktop/` 并执行：

```sh
pnpm dlx @tauri-apps/cli@2.13.0 build --target universal-apple-darwin --bundles dmg
```

在 Windows 或 Linux 上，先安装 [Tauri 先决条件](https://v2.tauri.app/start/prerequisites/)，再从 `desktop/` 构建桌面窗口。Linux CI 验证原生安装、升级和外部 daemon 连接。macOS CI 从实际 `.dmg` 拷贝应用，在 PATH 无 Node 和 pnpm 的环境中验证工作台自动连接及退出后重开。

### 发布桌面安装包

普通 PR 只跑常规测试；改到桌面入口时，Desktop P5 只跑桌面编译和代码测试，不生成安装包。安装、升级和三平台打包都只在版本 tag 流程里执行。

发版时先运行 `node scripts/set-version.mjs 0.2.0`，把 `package.json`、`desktop/src-tauri/tauri.conf.json` 和 `Cargo.toml` 的版本号改成同一个值，提交后打 tag 并推送（`git tag v0.2.0 && git push origin v0.2.0`）。Release 工作流先核对 tag 和这三个文件的版本号，不一致就停止。接着跑完整测试：核心、DSH、适配器和桌面工作流，包括 Linux 上 daemon 与桌面窗口的联调。全部通过后在三个平台分别打包：macOS 通用版 `.dmg`（同时支持 Apple 芯片和 Intel），Windows `.msi` 和 `-setup.exe`，Linux `.deb` 和 `.AppImage`。tag 只能是 `v主.次.修订` 这种纯数字格式，因为 Windows 安装包不接受预发布后缀。打好的包附在同名的 GitHub Release 草稿上，由 Owner 检查后手动发布。macOS Release 草稿复用已通过安装启动测试的同一个 `.dmg`。目前未配置 Developer ID 签名和 Apple 公证，从互联网下载的构建可能受到 Gatekeeper 限制。Windows 仍可能显示 SmartScreen 提示。

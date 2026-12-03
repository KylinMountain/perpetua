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

桌面端打开新内核的 Employee 工作台。先为 daemon 设置 `PERPETUA_CONTROL_TOKEN`，执行 `perpetua employee start`，再打开桌面窗口并在页面输入令牌。默认地址为 `http://127.0.0.1:7431/`。使用自定义端口时，分别为 daemon 和桌面进程设置相同的 `PERPETUA_CONTROL_PORT`。窗口仅允许配置好的本机来源，页面和浏览器共享同一个工作台。

在安装 [Tauri 先决条件](https://v2.tauri.app/start/prerequisites/) 后，从 `desktop/` 运行 `pnpm dlx @tauri-apps/cli@2.13.0 build --no-bundle`。在 Debian 或 Ubuntu 上，可接着运行 `pnpm dlx @tauri-apps/cli@2.13.0 bundle --bundles deb` 并安装生成的 `.deb`。桌面窗口和 daemon 分别运行，关闭窗口后仍可通过 CLI 查询 Employee。改动 `desktop/` 的 PR 会跑桌面工作流，发版时也会再跑一遍：Linux 验证原生安装、升级、自定义端口和关闭窗口后的 daemon 访问。macOS 和 Windows 工作流编译原生窗口，安装与升级仍需在对应主机验收。

### 发布桌面安装包

发版时先运行 `node scripts/set-version.mjs 0.2.0`，把 `package.json`、`desktop/src-tauri/tauri.conf.json` 和 `Cargo.toml` 的版本号改成同一个值，提交后打 tag 并推送（`git tag v0.2.0 && git push origin v0.2.0`）。Release 工作流先核对 tag 和这三个文件的版本号，不一致就停止。接着跑完整测试：核心、DSH、适配器和桌面工作流，包括 Linux 上 daemon 与桌面窗口的联调。全部通过后在三个平台分别打包：macOS 通用版 `.dmg`（同时支持 Apple 芯片和 Intel），Windows `.msi` 和 `-setup.exe`，Linux `.deb` 和 `.AppImage`。tag 只能是 `v主.次.修订` 这种纯数字格式，因为 Windows 安装包不接受预发布后缀。打好的包附在同名的 GitHub Release 草稿上，由 Owner 检查后手动发布。安装包还没有代码签名：macOS 首次打开要右键选「打开」，Windows 会出现 SmartScreen 提示。安装包只含桌面窗口，daemon 仍需按上文单独安装。

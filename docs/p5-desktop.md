# P5 Web、桌面与远程运维

## 安装、浏览器和远程运维

```sh
pnpm build
npm pack
npm install --global --prefix "$HOME/.local" ./perpetual-0.1.0.tgz
"$HOME/.local/bin/perpetual" --help
```

Linux 可将 [systemd 用户服务](../deploy/perpetual.service) 放在 `~/.config/systemd/user/`。在权限为 0600 的 `~/.config/perpetual/daemon.env` 中设置 `PERPETUAL_API_TOKEN` 和所需 adapter 环境变量，执行 `systemctl --user daemon-reload`、`systemctl --user enable --now perpetual`。系统需要用户服务会话，且服务的 PATH 中须有 Node 24+。升级时用相同步骤安装新版本，再重启服务。

手动运行 `perpetual daemon 4317` 也可启动 Web 面板。在浏览器打开 [本机面板](http://127.0.0.1:4317/)，输入至少 24 字符的访问令牌。面板展示项目预算、任务状态及执行器，并按项目合并待批准、阻塞、失败与待核对项。独立 daemon 持有运行状态，关闭页面后仍继续处理任务。

远程通过 SSH 连接目标主机使用 CLI 管理。查看面板时使用 SSH 端口转发，例如 `ssh -N -L 4317:127.0.0.1:4317 your-host`。HTTP 服务只绑定回环接口，带令牌的状态 API 支持 `/api/report` 和 `/api/events?after=0`。

### 桌面壳

The desktop window and browser dashboard share the same language selector. The initial language follows the WebView or browser locale. Choose **English** or **简体中文** in the header to save your preference on that client.

桌面端连接本机 4317 端口，先独立启动 daemon。在安装 [Tauri 先决条件](https://v2.tauri.app/start/prerequisites/) 后，从 `desktop/` 运行 `pnpm dlx @tauri-apps/cli@2.13.0 build --no-bundle`。在 Debian 或 Ubuntu 上，可接着运行 `pnpm dlx @tauri-apps/cli@2.13.0 bundle --bundles deb` 并安装生成的 `.deb`。桌面代码只创建窗口，没有原生命令权限。原生构建、安装与升级，以及退出后 daemon 存活的验证由 Linux 工作流执行。macOS 和 Windows 工作流编译原生窗口，两平台的安装与升级验证需在对应主机上执行。

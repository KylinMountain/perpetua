## 开发流程（快发快验）

所有 agent（研发、运营、实验室）共用这一套流程：

1. **分支**：从 `origin/main` 开短分支，命名 `PP-<五位编号>-<简短描述>`。PR 的目标分支是 `dev`，不是 `main`。
2. **dev 分支**：本地和远端维护一个 `dev` 做集成预览，从 `origin/main` 拉。定期把 `dev` rebase 到最新 `main`，别让它漂移。
3. **PR 与 review**：每个修复一个 PR，写清改了什么、怎么验证；review 通过后再合入 `dev`。
4. **本地验证**：合进 `dev` 后，在 dev 上起一个 daemon 跑一遍：

   ```sh
   cd <repo>
   pnpm build
   node dist/cli.js employee start 7431
   ```

   本地同时只能起一个 daemon；同一个 `~/.perpetua/employee.sqlite` 不能被两个进程同时打开。桌面 app 开着时先退出它（退出桌面 app 会连带关掉它自带的 daemon）。
5. **回 main**：验证通过后，再从 `dev` 提回 `main`；没验过不合 `main`。
6. **汇报摘要**：压在 1000 字以内（这条上限正在 PP-00011 里修，修好之前先遵守）。

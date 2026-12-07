## 开发流程（快发快验）

所有 agent（研发、运营、实验室）共用这一套流程：

1. **功能分支**。从最新的 `origin/main` 开短分支，命名 `PP-<五位编号>-<简短描述>`。修复先复现问题，功能先明确用户入口和验收条件。每项改动各开一个面向 `main` 的 PR。
2. **单 PR 验证**。默认验证该 PR 当前提交与最新 `origin/main` 的合并结果，运行 CI 和改动涉及的测试。涉及网页或 daemon 时，用这份合并结果启动服务，从实际入口走一遍受影响的流程。
3. **跨分支联调**。多个改动确实需要一起验证时，用 `dev` 合入选中的功能分支，PR 保持打开。记录本次使用的 `main` 基线和各分支提交。如果已有的 `dev` 包含本次范围之外且尚未进入 `main` 的改动，就从最新 `origin/main` 开本地临时分支，只合入本次要测的提交。同步共享 `dev` 时，保留已发布的历史。
4. **启动本地工作台**。在待验证代码的目录里编译并启动 daemon，用浏览器打开 `http://127.0.0.1:7431/`。

   ```sh
   pnpm build &&
     PERPETUA_EMPLOYEE_DB="$HOME/.perpetua/employee.sqlite" \
     PERPETUA_CONTROL_TOKEN="$(cat "$HOME/.perpetua/control-token")" \
     node dist/cli.js employee start 7431
   ```

   开发 daemon 沿用桌面版的数据库和令牌。启动前先停止占用数据库的 daemon。桌面应用正在运行时，退出桌面应用即可停止它自带的 daemon。
5. **合入 `main`**。把验证过的 PR 提交、`main` 基线和结果写回原 PR。PR 提交或 `main` 有相关变动时，补验受影响的路径。评审、CI 和所需验证通过后，逐个合并原 PR。有依赖的 PR 按顺序合并，后续 PR 基于更新后的 `main` 验证。
6. **汇报摘要**。摘要控制在 1000 字以内，完整内容写入报告正文。

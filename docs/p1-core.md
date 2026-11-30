# P1 运行内核

P1 通过 CLI 和独立 daemon 运行，使用 Node 24、SQLite WAL 和 Fake adapter。目标是先复现同一套审批、执行、证据和崩溃恢复规则。

## 运行

```sh
pnpm install --frozen-lockfile
pnpm test
p1_demo=$(mktemp -d)
mkdir "$p1_demo/work"
export PERPETUAL_DB="$p1_demo/state.sqlite"
node dist/cli.js project add demo "$p1_demo/work" 10
cat > "$p1_demo/task.json" <<'JSON'
{
  "id":"demo-1", "projectId":"demo", "goal":"验证持久运行和证据验收",
  "prompt":"hello", "evidencePath":"proof.txt",
  "expectedSha256":"2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
  "adapter":"fake", "reserveUnits":1
}
JSON
node dist/cli.js submit user fixture "$p1_demo/task.json"
node dist/cli.js authorize demo-1 300
node dist/cli.js run-once
node dist/cli.js report
node dist/cli.js events
```

任务应进入 `completed`。期望摘要在审批前固定，结果中包括 `dispatch.finished` 和证据。常驻使用 `node dist/cli.js daemon`。并发 worker 数用 `PERPETUAL_WORKERS` 设置，默认为 1。

## 验收边界

- 重投相同 `source/event_id` 和参数复用任务，参数变更的重投被拒绝。
- 领取任务时事务性核对策略版本、授权有效期和项目预算。领取时预留，结算后按实际已知用量计入。既有数据库里配置的组合上限仍参与准入。
- 同一个工作目录及相互包含的目录禁止并行使用。当持有者失联，运行被标为 `unknown`，预留和目录占用持续到显式核对。过期 worker 的完成回报被拒绝。
- 证据限定在工作目录中的新文件。路径、摘要、任务状态和审计记录经过独立检查。
- P1 启用 Fake adapter。真实运行时、模型规划、外部入口和界面由后续阶段接入。已存在的数据库按原版本打开。新建数据库使用 P1 schema，后续版本可原地升级。

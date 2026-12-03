#!/usr/bin/env node
// The secretary's `./perpetua` tool. Agents run it inside their own sandbox, which may forbid network access, so it
// talks to the daemon through files in the secretary's own directory: a request in .perpetua/requests, an answer in
// .perpetua/responses. The daemon only reads requests while one of the secretary's turns is running.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const usage = `./perpetua 命令

  projects                         所有项目：id、状态、部门、目录、分支、最近汇报
  sessions 项目id                   这个项目最近的 Claude Code / Codex / DSH 会话：工具、会话 id、标题、时间
  work 项目id --goal "要做的事" (--resume 工具:会话id | --new [工具]) [--worktree | --main]
                                   交给研发部，立刻开干。工具是 claude、codex 或 dsh。
                                   --resume 在那个会话所在的目录接着做；--new 时主目录干净、在主分支、
                                   没人在用就在主目录做，否则从主分支开独立工作区和分支。
                                   --worktree / --main 强制其中一种
  jobs [项目id]                     研发部的工单和进度，每行开头是工单 id
  review 工单id pass               他说验收通过
  review 工单id return --note "理由"  他说退回修改，带上他的理由
  publication 项目id 发布id          看一条等他审批的模拟发布的稿子
  publish 项目id 发布id approve|cancel  他说批准或打回这条模拟发布
  notifications                    没发出去或不确定发没发出去的系统通知，每行开头是序号
  notify-retry 序号 [--again]        重发这条通知；不确定发没发出去的要加 --again（他知道可能重复提醒后）
  pause 项目id [--days N]           暂停项目
  resume 项目id                     恢复暂停的项目
  stop 项目id                       不再推进这个项目（只在他明确说了时用）
  continue 项目id [--note "要求"]   记下让项目继续推进
  choose 汇报id 选项id              替他回答部门的一个决定（只在他明确选了时用）
  idea "想法"                       记下一个想法
  quiet 22:00 08:00 | quiet off     设或取消免打扰时段`;

const [workspace, ...args] = process.argv.slice(2);
if (!workspace || !args.length || args[0] === 'help' || args[0] === '--help') {
  process.stdout.write(usage + '\n');
  process.exit(workspace && args.length ? 0 : 2);
}
const id = randomUUID();
const requests = join(workspace, '.perpetua', 'requests');
const responses = join(workspace, '.perpetua', 'responses');
mkdirSync(requests, { recursive: true, mode: 0o700 });
mkdirSync(responses, { recursive: true, mode: 0o700 });
const temporary = join(requests, id + '.tmp');
writeFileSync(temporary, JSON.stringify({ args }), { mode: 0o600 });
renameSync(temporary, join(requests, id + '.json'));
const answer = join(responses, id + '.json');
for (let waited = 0; waited < 120_000; waited += 100) {
  let text: string | undefined;
  try { text = readFileSync(answer, 'utf8'); } catch { await sleep(100); continue; }
  rmSync(answer, { force: true });
  const { ok, output } = JSON.parse(text) as { ok: boolean; output: string };
  (ok ? process.stdout : process.stderr).write(output + '\n');
  process.exit(ok ? 0 : 1);
}
rmSync(join(requests, id + '.json'), { force: true });
process.stderr.write('Perpetua 没有回应。\n');
process.exit(1);

#!/usr/bin/env node
// The secretary's `./perpetua` tool. Agents run it inside their own sandbox, which may forbid network access, so it
// talks to the daemon through files in the secretary's own directory: a request in .perpetua/requests, an answer in
// .perpetua/responses. The daemon only reads requests while one of the secretary's turns is running.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const usage = `./perpetua 命令

  delegate --spec JSON              一次登记本轮所有明确的新委托（最多 8 项）；返回登记状态，不等后端启动
                                    commands: [{args:[命令,参数…],label,sourceMessageId?,after?}]
                                    支持 open、research、collect --write；after 是须先登记成功的事项序号（从 1 开始，不等执行完成）
                                    pendingQuestions: 未明确而要问老板的事项，不会自动派出
  projects                         所有项目：id、状态、部门、目录、分支、最近汇报
  sessions 项目id                   这个项目最近的 Claude Code / Codex / DSH 会话：工具、会话 id、标题、时间
  team                             员工、岗位、部门团队与在办工单
  decisions                        待决事项及已向老板展示的固定版本
  open 项目id --goal "要做的事" (--resume 工具:会话id | --new [工具]) [--worktree | --main]
                                   开新单交给研发部，立刻开干。他说开新单才用；项目里有没收尾的单就用 add 挂上去。
                                   工具是 claude、codex 或 dsh。
                                   --resume 在原会话继续；--new 默认让研发 Agent 判断是否需要工作树。
                                   --worktree 要求独立工作树（Perpetua 建，DSH 桌面由 DSH 建）；--main 指定主目录。
                                   可加 --employee 员工id 或 --team 团队id
                                   --content-project 运营项目id [--editor 编辑id] [--reviewer 审稿id]
                                   加 --backlog 只记下不开工（Backlog）
                                   做完是 In Review：他说没问题用 done，要改用 add；缺东西是 Blocked
  tickets [项目id]                  工单：单号、标题、状态、负责人、第几轮、当前工单、追加；已收尾的在后面
  ticket-status 单号                只查这张工单的当前状态，不派活、不找执行器
  jobs [项目id]                     研发部的工单和进度，每行开头是工单 id
  work-requests [项目id]            通用工单、牵头人、分配版本及可移交状态
  transfer-work-request 工单id --project 项目id --version N (--employee 员工id | --team 团队id) --note "原因"
                                   老板明确指定接手人后移交；在途或未知执行先核对，不扩大原授权
  done 单号 [--note "老板原话"]    他说完成了：任意没收尾的工单都直接 Done；会提示当前状态、PR 和追加要求，但不拦着
  add 单号 --note "他的原话"         他要改、补上缺的或追加要求：同一工单在原会话、原工作区接着做（Todo）；
                                   正在做或排着的，这一轮交回后接着做；已 Done 的重开
  park 单号                        先放着（Backlog）：还没开工的、In Review 或 Blocked 的
  start 单号                       Backlog 的工单开工（Todo）
  keep-open 单号                   他说先别收尾：PR 合并了也开着，等他说收尾
  unlink-pr 单号 PR号 [--repo 仓库] 他说这个 PR 不算这张单的：摘掉，不再自动挂回
  cancel 单号 --note "原因"         不做了，取消这张单（在做的先停）
                                   旧名 work / revise-work / close-work / park-work / start-work / cancel-work 照样能用
  confirm-stopped 工单id --attempt N  已经确认原 worker 退出后核对恢复
  handoff 工单id --project 运营项目id [--employee 编辑id]  交接工程材料
  review-draft 稿件id [--employee 审稿id] [--digest 材料摘要]  独立审稿
  cancel-draft 稿件id --note "原因"   取消文章及其在途工作
  retry-draft 稿件id [--checked]     卡住的稿子接着走：用已经写好的去审稿，不重写；--checked 只在老板说写稿已停时用
  confirm-draft-stopped 稿件id       核实取消的写稿进程已退出
  drafts [项目id]                   查稿件标题、工单号和发表状态
  confirm-publication 单号          老板明确说这篇已经公开发表时使用，登记确认并完成工单
  publication 项目id 发布id          看一条等他审批的模拟发布的稿子
  publish 项目id 发布id approve|cancel  他说批准或打回这条模拟发布
  notifications                    没发出去或不确定发没发出去的系统通知，每行开头是序号
  notify-retry 序号 [--again]        重发这条通知；不确定发没发出去的要加 --again（他知道可能重复提醒后）
  pause 项目id [--days N]           暂停项目
  resume 项目id                     恢复暂停的项目
  stop 项目id                       不再推进这个项目（只在他明确说了时用）
  continue 项目id [--note "要求"]   记下让项目继续推进
  topics 运营项目id                 让内容创作部用过去 24 小时尚未出题的收录出选题
  choose 汇报id 选项id [--shown 展示id]  回答此前实际展示的部门决定与方案版本
  idea "想法"                       记下一个想法
  ideas                            想法、研究进度与实验室额度
  idea-detail 想法id                有版本的研究报告、来源、未知与在途执行
  lab-config --spec JSON            设置已授权实验室项目的周预算和并发
  research 想法id --spec JSON        问题、标准、调用上限、期限明确的研究或原型验证；结论直接交给老板
  idea-decide 想法id --spec JSON [--shown 展示id]  暂存、放弃、条件恢复或转入已建立的下游
  idea-observe 想法id --spec JSON    记录新证据及满足的重访条件
  idea-reconcile 想法id --spec JSON  核对未知执行已停止、证据与实际用量
  quiet 22:00 08:00 | quiet off     设或取消免打扰时段`;

const [workspace, ...args] = process.argv.slice(2);
if (!workspace || !args.length || args[0] === 'help' || args[0] === '--help') {
  process.stdout.write(usage + '\n');
  process.exit(workspace && args.length ? 0 : 2);
}
const id = randomUUID();
let turnId: string;
try { turnId = JSON.parse(readFileSync(join(workspace, '.perpetua', 'active-turn.json'), 'utf8')).turnId; }
catch { process.stderr.write('这一轮对话已经结束（已回复或已超时），命令没有执行。不要再办理，也不要自己改任何文件；直接结束这轮回复，老板的要求会在下一轮重新处理。\n'); process.exit(1); }
if (args[0]==='delegate' && args.length===3 && args[1]==='--spec' && Buffer.byteLength(args[2]!)>95_000) {
  process.stderr.write('委托清单太大；没有登记。\n'); process.exit(2);
}
const requests = join(workspace, '.perpetua', 'requests');
const responses = join(workspace, '.perpetua', 'responses');
mkdirSync(requests, { recursive: true, mode: 0o700 });
mkdirSync(responses, { recursive: true, mode: 0o700 });
const temporary = join(requests, id + '.tmp');
writeFileSync(temporary, JSON.stringify({ args, turnId }), { mode: 0o600 });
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

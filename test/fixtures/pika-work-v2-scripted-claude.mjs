import { fixtureWriterDirectory } from './writer-destination.mjs';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const args = process.argv.slice(2);
if (args.includes('/usage')) {
  console.log(JSON.stringify({ is_error: false, result: 'Current session: 0% used\nCurrent week: 0% used' }));
  process.exit(0);
}
if (!args.includes('--output-format')) process.exit(1);

let prompt = '';
for await (const chunk of process.stdin.setEncoding('utf8')) prompt += chunk;
const qa = process.env.QA_WORK_V2_ROOT;
const trace = event => appendFile(join(qa, 'trace'), event + '\n');
const resume = args.indexOf('--resume');
const sessionId = resume >= 0 ? args[resume + 1] : randomUUID();
const reply = result => console.log(JSON.stringify({ is_error: false, type: 'result', subtype: 'success', num_turns: 1, permission_denials: [], result, session_id: sessionId }));

async function waitForGate(name) {
  const deadline = Date.now() + 20_000;
  do {
    const gate = await readFile(join(qa, name), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (gate === 'open') return;
    await delay(30);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + name);
}

const replay = await readFile(join(qa,'workflow-replay.json'),'utf8').then(JSON.parse,error=>{
  if (error.code!=='ENOENT') throw error;
});

if (args.includes('--max-turns') && args[args.indexOf('--max-turns') + 1] === '40') {
  const competingEditorial = /\[老板说\] 记录实际体验 (QA-[ABC])/.exec(prompt)?.[1];
  if (replay && prompt.includes('[老板说] '+replay.inputs[0].text)) {
    // Record the owner question, run the real material browser and let the
    // secretary tool append its actual archived page to the model reply.
    await promisify(execFile)('./perpetua',['materials'],{timeout:4000});
    await trace('replay:archive');
    reply('按素材库原顺序列给你，没有开稿。');
  } else if (replay && prompt.includes('[老板说] '+replay.inputs[1].replayText)) {
    const selected=replay.inputs[1];
    // Critically use a page ordinal, not the known URL. The real tool must bind
    // it to the already displayed source, even if newer archive data appeared.
    // Record entry to the command, not CLI return; the worker doesn't wait for reply text.
    await trace('replay:selection');
    await promisify(execFile)('./perpetua',['collect','--write','--material-number',String(selected.selectedRowOneBased),
      '--title',selected.title,'--note',selected.summary,'--project','qa-replay-ops'],{timeout:4000});
    reply('这一条素材已经登记成稿单。');
  } else if (replay?.inputs[2]?.text && prompt.includes('[老板说] '+replay.inputs[2].text)) {
    // The fixture is a deterministic renderer of the real read tools, not
    // proof that the real model reproduces this wording.
    const {stdout:list}=await promisify(execFile)('./perpetua',['drafts','qa-replay-ops'],{timeout:4000});
    const key=/^([A-Z][A-Z0-9]*-\d+) {2}qa-replay-ops ·/m.exec(list)?.[1];
    if (!key) throw new Error('No originating draft in read-only replay');
    const {stdout:status}=await promisify(execFile)('./perpetua',['ticket-status',key],{timeout:4000});
    await trace('replay:status');
    reply(status.trim());
  } else if (competingEditorial) {
    const project=competingEditorial==='QA-B'?'qa-editorial-b':'qa-editorial-a';
    await promisify(execFile)('./perpetua',['collect','--write','--note','隔离素材 '+competingEditorial,
      '--title',competingEditorial,'--project',project],{timeout:4000});
    reply('已登记：'+competingEditorial);
  } else if (prompt.includes('[老板说] 把这次亲身经验整理成一篇文章')) {
    await trace('secretary:write-request');
    await promisify(execFile)('./perpetua', ['collect', '--write', '--note', '这是一次本地体验，不作为外部事实。',
      '--title', 'Pika QA 内容稿', '--project', 'qa-work-v2-ops'], { timeout: 4000 });
    reply('已登记这篇稿。');
  } else if (prompt.includes('[老板说] 把实验室这份报告写成公众号')) {
    const ticket = /\[老板说\] 把实验室这份报告写成公众号：([A-Z]+-\d+)/.exec(prompt)?.[1];
    if (!ticket) throw new Error('Scripted owner message lacks research ticket');
    // Record the request before dispatch. The worker can finish before the CLI returns.
    await trace('secretary:handoff-request');
    const { stdout } = await promisify(execFile)('./perpetua', ['collect', '--write', '--research', ticket,
      '--title', 'Pika QA 研究转公众号', '--project', 'qa-work-v2-ops'], { timeout: 4000 }).catch(error => {
        if (typeof error.stdout !== 'string' || !error.stdout.trim()) throw error;
        return {stdout:error.stdout};
      });
    reply(stdout.trim());
  } else if (prompt.includes('[老板说] 帮我分别跟进这两件研发事')) {
    const spec = { commands: [
      { args: ['open', 'qa-command-a', '--goal', 'Pika QA ALPHA — generate first marker', '--new', 'claude', '--main'],
        label: '生成第一个标记' },
      { args: ['open', 'qa-command-b', '--goal', 'Pika QA BETA — generate second marker', '--new', 'claude', '--main'],
        label: '生成第二个标记', after: 1 },
    ], pendingQuestions: ['如果还要第三项，放到哪个项目？'] };
    await promisify(execFile)('./perpetua', ['delegate', '--spec', JSON.stringify(spec)], { timeout: 4000 });
    await trace('secretary:bundle-registered');
    reply('两项委托已登记，请告诉我第三项放到哪个项目。');
  } else if (prompt.includes('[老板说] 你在吗？今天先聊一句。')) {
    await trace('secretary:start');
    await waitForGate('secretary');
    await trace('secretary:end');
    reply('只是一句聊天，不用开工单。');
  } else {
    reply('这条部门进展已经收到。');
  }
} else if (args.includes('Read,Write,Edit,Glob,Grep,Bash,WebSearch,WebFetch')) {
  const ticket = ['ALPHA', 'BETA'].find(label => prompt.includes('Pika QA ' + label));
  if (!ticket) throw new Error('Unexpected engineering fixture prompt');
  await trace('engineering:' + ticket + ':start');
  await waitForGate(ticket);
  await writeFile(join(process.cwd(), 'qa-result.txt'), ticket + ' completed\n');
  await trace('engineering:' + ticket + ':end');
  reply('产物已写入 qa-result.txt，请验收。\nSTATUS: IN_REVIEW');
} else if (args.includes('Skill,Read,Write,Edit,Glob,Grep,WebSearch,WebFetch,Bash,mcp__chrome-devtools')) {
  const directory = await fixtureWriterDirectory(prompt);
  const part=/隔离素材 (QA-[ABC])/.exec(prompt)?.[1];
  await mkdir(directory, { recursive: true });
  const research = /实验室研究工单：([A-Z]+-\d+)/.exec(prompt)?.[1];
  const title = research ? 'Pika QA 研究转公众号' : part ?? 'Pika QA 内容稿';
  if (research) {
    const record = JSON.parse(await readFile(join(directory, 'sources', 'lab-' + research + '.json'),'utf8'));
    if (!record.digest || !record.body.summary.includes('Pika QA 研究结论')) throw new Error('Draft lacks exact frozen report');
    await writeFile(join(directory, 'sources', 'web-evidence.html'),
      '<h1>保留的网页证据</h1><img src="https://example.invalid/QA_HTML_SOURCE_IMAGE"><script>QA_SOURCE_SCRIPT</script>');
    await writeFile(join(directory, 'sources', 'final.wx.html'), '<p>QA_MISPLACED_LAYOUT</p>');
  }
  await writeFile(join(directory, 'final.md'), '# ' + title + '\n\n这里是在本地验证工作流，没有验证线上账号。\n'
    + '![图示](https://example.invalid/QA_SUPPLIED_IMAGE_URL)\n<img src="data:image/png;base64,QA_SUPPLIED_IMAGE_DATA" />\n');
  await writeFile(join(directory, 'final.wx.html'),
    '<h1>' + title + '</h1><img src="data:image/png;base64,PikaQA_TRUNCATED_LAYOUT_MARKER">');
  await trace(part?'write:'+part+':completed':'write:completed');
  reply(JSON.stringify({ title }));
} else if (args.includes('--tools') && args[args.indexOf('--tools') + 1] === '') {
  if (!prompt.includes('final.md') || prompt.includes('final.wx.html') || prompt.includes('PikaQA_TRUNCATED_LAYOUT_MARKER')) {
    throw new Error('Reviewer did not receive Markdown-only materials');
  }
  const frozen = JSON.parse(prompt.split('\n冻结材料：\n').at(-1));
  for (const flag of ['--bare','--restricted','--strict-mcp-config','--no-session-persistence','--disable-slash-commands']) {
    if (!args.includes(flag)) throw new Error('Missing unprivileged review flag ' + flag);
  }
  if (args[args.indexOf('--disallowed-tools') + 1] !== '*' || args.includes('--resume') || args.includes('--allowedTools') ||
      (await readdir(process.cwd())).length !== 0 || !frozen.markdown.text.includes('没有验证线上账号') ||
      frozen.markdown.absolutePath || frozen.sources.some(source => source.absolutePath) ||
      /QA_(?:SUPPLIED_IMAGE_URL|SUPPLIED_IMAGE_DATA|SOURCE_SCRIPT|HTML_SOURCE_IMAGE|MISPLACED_LAYOUT)/.test(prompt))
    throw new Error('Review process got a project workspace, a tool, or non-editorial input');
  if (frozen.title === 'Pika QA 研究转公众号' && (!frozen.sources.some(source => source.text.includes('Pika QA 研究结论')) ||
    !frozen.sources.some(source => source.text === '保留的网页证据'))) throw new Error('Exact handoff/text source missing');
  const part=/QA-[ABC]/.exec(String(frozen.title))?.[0];
  if (part) await trace('review:'+part+':start');
  if (part==='QA-A') await waitForGate('review-QA-A');
  await trace(part?'review:'+part+':completed':'review:completed');
  reply(JSON.stringify({ version: 1, reviewId: frozen.reviewId, packageDigest: frozen.packageDigest, status: 'completed',
    report: '本轮只审阅 Markdown 和已冻结材料。文章把孤立测试与线上验证明确分开，没有引入不实说法。可由负责人决定是否采用。' }));
} else if (args.includes('--no-chrome') && !args.includes('--bare')) {
  if (!prompt.includes('Pika QA 本地研究')) throw new Error('Unexpected research fixture prompt');
  await trace('research:completed');
  reply(JSON.stringify({
    summary: 'Pika QA 研究结论：本地流程可以追溯，不代表线上交付。',
    facts: [{ claim: '这是隔离测试的可核对记录。', source: '内置测试材料' }],
    inferences: [], unknowns: ['真实飞书和 DSH 未覆盖。'], counterEvidence: [],
    recommendation: { action: 'validate', reason: '仅验证本地状态', nextStep: '核对报告', estimatedUnits: 0,
      stopCondition: '本次报告归档即结束' },
  }));
} else {
  throw new Error('Unexpected fixture model invocation');
}

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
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
const reply = result => console.log(JSON.stringify({ is_error: false, result, session_id: randomUUID() }));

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

if (args.includes('--max-turns') && args[args.indexOf('--max-turns') + 1] === '40') {
  if (prompt.includes('[老板说] 把这次亲身经验整理成一篇文章')) {
    await trace('secretary:write-request');
    await promisify(execFile)('./perpetua', ['collect', '--write', '--note', '这是一次本地体验，不作为外部事实。',
      '--title', 'Pika QA 内容稿', '--project', 'qa-work-v2-ops'], { timeout: 4000 });
    reply('已登记这篇稿。');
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
  const directory = /（绝对路径 ([^\n]+)）。下文/.exec(prompt)?.[1] ?? process.cwd();
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'final.md'), '# Pika QA 内容稿\n\n这里是在本地验证工作流，没有验证线上账号。\n');
  await writeFile(join(directory, 'final.wx.html'),
    '<h1>Pika QA 内容稿</h1><img src="data:image/png;base64,PikaQA_TRUNCATED_LAYOUT_MARKER">');
  await trace('write:completed');
  reply(JSON.stringify({ title: 'Pika QA 内容稿' }));
} else if (args.includes('Read,Glob,Grep')) {
  if (!prompt.includes('final.md') || prompt.includes('final.wx.html') || prompt.includes('PikaQA_TRUNCATED_LAYOUT_MARKER')) {
    throw new Error('Reviewer did not receive Markdown-only materials');
  }
  const frozen = JSON.parse(prompt.split('\n冻结材料：\n').at(-1));
  await trace('review:completed');
  reply(JSON.stringify({ version: 1, reviewId: frozen.reviewId, packageDigest: frozen.packageDigest, status: 'completed',
    report: '本轮只审阅 Markdown 和已冻结材料。文章把孤立测试与线上验证明确分开，没有引入不实说法。可由负责人决定是否采用。' }));
} else if (args.includes('--no-chrome')) {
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

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const args = process.argv.slice(2);
if (args.includes('/usage')) {
  console.log(JSON.stringify({ is_error: false, result: 'Current session: 0% used\nCurrent week: 0% used' }));
  process.exit(0);
}
if (!args.includes('--output-format')) process.exit(1); // Quota discovery is not a model turn.
let prompt = '';
for await (const chunk of process.stdin.setEncoding('utf8')) prompt += chunk;
const tool = async (...argv) => (await promisify(execFile)('./perpetua', argv, { timeout: 4000 })).stdout;
const reply = result => console.log(JSON.stringify({
  result, is_error: false, session_id: args.includes('--resume') ? args[args.indexOf('--resume') + 1] : randomUUID(),
}));
async function trace(stage) {
  await appendFile(process.env.QA_TRACE, stage + '\n');
}
if (args.includes('--max-turns') && args[args.indexOf('--max-turns') + 1] === '40') {
  if (prompt.includes('[老板说] QA阻塞A')) {
    await trace('a-enter');
    const deadline = Date.now() + 15_000;
    while (!(await stat(process.env.QA_TRACE + '.release-a').catch(() => undefined))) {
      if (Date.now() > deadline) throw new Error('Test did not release A');
      await delay(40);
    }
    await trace('a-release');
    reply('A 已释放。');
  } else if (prompt.includes('[老板说] QA独立B')) {
    await trace('b-enter');
    const result = await tool('open', 'qa-eng', '--goal', 'QA研发标记：隔离 B 工单', '--new', 'claude', '--main');
    const ticket = /工单 ([A-Z0-9]+-\d+)/.exec(result)?.[1];
    if (!ticket) throw new Error('B did not get an exact ticket: ' + result);
    await writeFile(process.env.QA_TRACE + '.b-ticket', ticket);
    if (prompt.includes('QA持住B答复')) {
      await trace('b-awaiting-reply');
      await delay(15_000);
    }
    reply('B 已登记。');
  } else if (prompt.includes('[老板说] QA依赖C')) {
    if (prompt.includes('你在独立派单轮')) {
      const ticket=await readFile(process.env.QA_TRACE + '.b-ticket', 'utf8');
      await tool('done',ticket).then(() => { throw new Error('Independent intake allowed closing a ticket'); }, error => {
        if (!error.stderr.includes('这一轮只接明确独立的新工单')) throw error;
      });
      await trace('c-deferred');
      reply('要等 A 的答复后才能继续。');
    } else {
      if (!prompt.includes('同一会话已登记的独立派单')) throw new Error('Lost the independent handoff in ordinary context');
      await trace('c-answered');
      reply('接着 A 的回复继续。');
    }
  } else if (prompt.includes('[老板说] QA独立研究') || prompt.includes('[老板说] QA猜测研究')) {
    const spec=JSON.stringify({projectId:'qa-lab',expectedVersion:1,maxUnits:1,maxAttempts:1,
      question:'QA研究是否能归档',criteria:'返回有来源的观察和局限'});
    if (prompt.includes('[老板说] QA独立研究')) {
      const idea=/\[老板说\] QA独立研究：想法 ([A-Za-z0-9_-]+)/.exec(prompt)?.[1];
      if (!idea) throw new Error('Exact current idea ID is missing');
      await tool('research',idea,'--spec',spec);
      reply('独立研究已登记。');
    } else if (prompt.includes('你在独立派单轮')) {
      const guess=await readFile(process.env.QA_TRACE + '.guess-idea', 'utf8');
      await tool('research',guess,'--spec',spec).then(() => { throw new Error('Started research on a guessed idea'); }, error => {
        if (!error.stderr.includes('这一轮只接明确独立的新工单')) throw error;
      });
      await trace('lab-guess-denied');
      reply('尚未确定你指的是哪条想法。');
    } else reply('需要核对你指的是哪条想法。');
  } else if (prompt.includes('[老板说] QA浏览素材')) {
    await tool('materials');
    reply('这是素材库。');
  } else if (prompt.includes('[老板说] QA口述开稿')) {
    await tool('collect', '--write', '--note', '我亲手试了一个流程；这里只记录个人经验，不引用外部事实。', '--title', 'QA原稿', '--project', 'qa-ops');
    reply('已登记这篇口述稿。');
  } else if (prompt.includes('[老板说] QA研发派单')) {
    await tool('open','qa-eng','--goal','QA研发标记：在工作目录写入 qa-delivery.txt','--new','claude','--main');
    reply('已登记研发单。');
  } else {
    reply('测试秘书已收到。');
  }
} else if (args.includes('Skill,Read,Write,Edit,Glob,Grep,WebSearch,WebFetch,Bash,mcp__chrome-devtools')) {
  const directory = /（绝对路径 ([^\n]+)）。下文/.exec(prompt)?.[1] ?? process.cwd();
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'final.md'), '# QA原稿\n\n这是一次本地实践。\n');
  await writeFile(join(directory, 'final.wx.html'), '<h1>QA原稿</h1><p>QA_LAYOUT_MUST_NOT_REACH_REVIEWER</p>');
  await trace('write');
  reply(JSON.stringify({ title: 'QA原稿' }));
} else if (args.includes('Read,Write,Edit,Glob,Grep,Bash,WebSearch,WebFetch')) {
  if (!prompt.includes('QA研发标记')) throw new Error('Unexpected Engineering scope');
  await writeFile(join(process.cwd(), 'qa-delivery.txt'), 'QA real workspace change\n');
  await trace('engineering');
  reply('已写入 qa-delivery.txt。\nSTATUS: IN_REVIEW');
} else if (args.includes('--no-chrome')) {
  if (!prompt.includes('QA研究是否能归档')) throw new Error('Unexpected research scope');
  await trace('research');
  reply(JSON.stringify({
    summary: 'QA研究证据：本地测试仅核对记录和回执。',
    facts: [{ claim: '回执来自隔离测试。', source: '内置测试素材' }],
    inferences: [], unknowns: ['没有接真实账号。'], counterEvidence: [],
    recommendation: { action: 'validate', reason: '只验证本地结果', nextStep: '核对原稿',
      estimatedUnits: 0, stopCondition: '存档即结束' },
  }));
} else if (args.includes('Read,Glob,Grep')) {
  if (!prompt.includes('final.md') || prompt.includes('final.wx.html') || prompt.includes('QA_LAYOUT_MUST_NOT_REACH_REVIEWER')) {
    throw new Error('Reviewer did not receive Markdown-only materials');
  }
  await trace('review');
  const report = '本次核对的是老板口述的本地实践。正文已经把个人经验和可独立验证的说法分开，没有把一次观察写成普遍结论。建议保留这个范围，并用一句具体的话说明复现条件。';
  const frozen = JSON.parse(prompt.split('\n冻结材料：\n').at(-1));
  // The system QA branch can be merged before or after the typed review receipt.
  reply(frozen.reviewId ? JSON.stringify({
    version: 1, reviewId: frozen.reviewId, packageDigest: frozen.packageDigest, status: 'completed', report,
  }) : report);
} else {
  throw new Error('Unexpected fixture model invocation');
}

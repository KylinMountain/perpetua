import { fixtureWriterDirectory } from './writer-destination.mjs';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = process.env.QA_WORK_V2_ROOT;
const { inputs, observed } = JSON.parse(await readFile(join(root,'workflow-replay.json'),'utf8'));
const args=process.argv.slice(2);
if (args[0]!=='--profile' || args[1]!=='headless' || !args.includes('--json') || args.includes('--session-id'))
  throw new Error('Expected a fresh headless fixture invocation for this writer attempt');
let prompt='';
for await (const chunk of process.stdin.setEncoding('utf8')) prompt+=chunk;
const brief=inputs[1];
if (!prompt.includes(brief.publicSourceUrl) || !prompt.includes(brief.title) || !prompt.includes(brief.summary))
  throw new Error('The writer did not get the same selected source and brief');
const directory = await fixtureWriterDirectory(prompt);
const inside=relative(root,directory);
if (!inside || isAbsolute(inside) || inside.startsWith('..')) throw new Error('Writer scratch is outside isolated daemon directory');
const traceFile=join(root,'trace');
const trace=(await readFile(traceFile,'utf8')).split('\n');
const use=trace.filter(event=>event.startsWith('replay:writer:started:')).length+1;
const attempt=observed.writerAttempts[use-1];
if (!attempt || attempt.verifiedManuscript || attempt.nativeTerminal!=='completed')
  throw new Error('Unexpected extra or unsupported replay writer attempt');
const sessionId='session-'+randomUUID();
console.log(JSON.stringify({type:'session',sessionId}));
await appendFile(traceFile,'replay:writer:started:'+use+'\n');
const deadline=Date.now()+12_000;
while ((await readFile(join(root,'replay-writer-'+use),'utf8').catch(error=>{
  if (error.code!=='ENOENT') throw error;
  return '';
}))!=='open') {
  if (Date.now()>=deadline) throw new Error('Timed out waiting on the replay writer gate');
  await delay(20);
}
// Production receives a successful transport terminal but no manuscript. The
// fixed strings and source-only artifacts are fixture replacements, not Mac text.
if (attempt.sourceFiles) {
  await mkdir(join(directory,'sources'),{recursive:true});
  for (let number=1;number<=attempt.sourceFiles;number++)
    await writeFile(join(directory,'sources','replay-placeholder-'+number+'.txt'),'Synthetic evidence fragment, not a manuscript.\n');
}
await appendFile(traceFile,'replay:writer:terminal:'+use+'\n');
console.log(JSON.stringify({type:'final',sessionId,reason:{kind:'completed'},
  text:attempt.finalReplyCategory==='generic_greeting' ? '你好，有什么需要？' : '已查阅资料，但没有交付稿件。'}));

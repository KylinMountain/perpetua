import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const args = process.argv.slice(2);
const option = key => args[args.indexOf(key) + 1];
const patch = await readFile(option('--patch'), 'utf8');
const hasMailbox = await access(join(process.cwd(), '.perpetua', 'active-turn.json')).then(() => true, () => false);
let prompt = '';
for await (const chunk of process.stdin.setEncoding('utf8')) prompt += chunk;
await writeFile(process.env.QA_DSH_INVOCATION, JSON.stringify({
  cwd: process.cwd(), permission: option('--permission-mode'), approval: option('--approval-policy'),
  profile: option('--profile'), hasMailbox, resumes: args.includes('--session-id'), prompt,
  disabledTools: [...patch.matchAll(/^- id: (\S+)\n  disabled: true$/gm)].map(match => match[1]),
}), { flag: 'wx' });
console.log(JSON.stringify({ type: 'session', sessionId: 'readonly-fixture-native' }));
console.log(JSON.stringify({ type: 'final', reason: { kind: 'completed' },
  text: process.env.QA_DSH_READONLY_REPLY ?? JSON.stringify({ kind:'answer',text:'这是 Web 上后一条消息的独立答复。' }) }));

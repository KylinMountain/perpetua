import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

/** Add a new CLI thread to an existing Codex project without changing its cwd or opening a second turn. */
export async function groupCodexThread(bin: string, directory: string, threadId: string): Promise<void> {
  const child = spawn(bin, ['app-server', '--listen', 'stdio://'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  let id = 0;
  let answer: ((value: unknown) => void) | undefined;
  const stop = () => answer?.(undefined);
  child.once('error', stop);
  child.once('exit', stop);
  child.stdin.on('error', stop);
  const deadline = setTimeout(() => { stop(); child.kill(); }, 5000);
  lines.on('line', line => {
    let message: { id?: number; result?: unknown };
    try { message = JSON.parse(line); } catch { return; }
    if (message?.id === id) answer?.(message.result);
  });
  const call = <T>(method: string, params: object) => new Promise<T | undefined>(resolve => {
    if (child.exitCode !== null || child.killed) { resolve(undefined); return; }
    answer = value => resolve(value as T | undefined);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
  });
  try {
    const ready = await call('initialize', { clientInfo: { name: 'perpetua', version: '1' }, capabilities: { experimentalApi: true } });
    if (!ready) return;
    child.stdin.write('{"jsonrpc":"2.0","method":"initialized","params":{}}\n');
    type ProjectPage = { data: { id: string; roots: { path: string }[] }[]; nextCursor?: string };
    let cursor: string | undefined;
    do {
      const page = await call<ProjectPage>('project/list', { limit: 100, cursor });
      const project = page?.data.find(item => item.roots.some(root => root.path === directory));
      if (project) {
        await call('thread/metadata/update', { threadId, projectId: project.id });
        return;
      }
      cursor = page?.nextCursor;
    } while (cursor);
  } finally {
    clearTimeout(deadline);
    lines.close();
    child.stdin.end();
    child.kill();
  }
}

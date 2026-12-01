import { spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { link, mkdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { id } from './domain.js';
import type { Execution, ExecutionResult } from './domain.js';
import type { AdapterControl } from './runtime.js';

const supportedDsh = '0.2.1-alpha.2';
const timeoutMs = 10_000;
const maxLine = 64 * 1024;
const maxEvents = 512;
const disabledPlugins = [
  'tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-fs', 'tool-fs-search', 'tool-skill', 'tool-subagent-control',
  'tool-subagent-list-agents', 'tool-subagent', 'tool-subagent-fork', 'tool-workflow', 'tool-todo', 'tool-goal',
  'tool-web', 'mcp-resources', 'session-title-llm',
  'tool-working-directory', 'plan-mode',
];

type DshConfig = { binary: string; provider: URL; packages: string };
const unknownStopped: ExecutionResult = { state: 'unknown', localStopped: true };

export function configuredDshText(env = process.env): DshConfig | undefined {
  const binaryPath = env.PERPETUA_DSH_TEXT_BIN;
  const providerUrl = env.PERPETUA_DSH_TEXT_PROVIDER;
  if (binaryPath === undefined && providerUrl === undefined) return;
  if (!binaryPath || !providerUrl || process.platform !== 'darwin') {
    throw new Error('The DSH text adapter requires macOS, a local DSH package and a loopback fixture provider');
  }
  const provider = new URL(providerUrl);
  if (provider.protocol !== 'http:' || provider.hostname !== '127.0.0.1' || !provider.port
    || provider.username || provider.password || provider.pathname !== '/' || provider.search || provider.hash) {
    throw new Error('DSH text provider must be an explicit loopback HTTP origin');
  }
  const binary = realpathSync(binaryPath);
  const packageDirectory = resolve(binary, '../..');
  const packages = resolve(packageDirectory, '../..');
  const metadata = JSON.parse(readFileSync(join(packageDirectory, 'package.json'), 'utf8')) as { name?: string; version?: string };
  if (binary !== join(packageDirectory, 'lib/bin.js') || basename(packages) !== 'node_modules'
    || metadata.name !== '@deepseek-ai/dsh' || metadata.version !== supportedDsh) {
    throw new Error('DSH text adapter requires the pinned @deepseek-ai/dsh package ' + supportedDsh);
  }
  return { binary, provider, packages };
}

function localProfile(directory: string, config: DshConfig) {
  const subtree = (path: string) => '(subpath ' + JSON.stringify(path) + ')';
  const literal = (path: string) => '(literal ' + JSON.stringify(path) + ')';
  const node = realpathSync(process.execPath);
  return `(version 1) (allow default)
    (deny file-read-data)
    (allow file-read-data ${subtree(directory)} ${subtree(config.packages)} ${literal(node)}
      (literal "/") (subpath "/System/Library") (subpath "/usr/lib") (subpath "/usr/share")
      (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))
    (deny file-write*) (allow file-write* ${subtree(directory)} (literal "/dev/null"))
    (deny network*) (allow network-outbound (remote tcp "localhost:${config.provider.port}"))
    (deny process-fork) (deny process-exec) (allow process-exec ${literal(node)})`;
}

export class DshTextAdapter {
  constructor(private readonly config: DshConfig, private readonly workRoot: string, private readonly artifacts: string) {}

  async start(execution: Execution, control: AdapterControl): Promise<ExecutionResult> {
    if (!execution.dshText || control.signal?.aborted) return unknownStopped;
    const operationId = id.parse(execution.operationId);
    await mkdir(this.workRoot, { mode: 0o700, recursive: true });
    const path = join(this.workRoot, operationId);
    let stopped = true;
    try {
      await mkdir(path, { mode: 0o700 });
      const work = await realpath(path);
      const patch = join(work, 'text-profile.json');
      await writeFile(patch, JSON.stringify(disabledPlugins.map(pluginId => ({ id: pluginId, disabled: true }))), {
        mode: 0o600, flag: 'wx',
      });
      stopped = false;
      const response = await this.run(execution.instruction, work, patch, control);
      stopped = true;
      if (!response) return unknownStopped;
      await mkdir(this.artifacts, { recursive: true, mode: 0o700 });
      const staged = join(this.artifacts, operationId + '.pending');
      await writeFile(staged, JSON.stringify({
        value: response.text, dshReceipt: { operationId, epoch: execution.epoch, sessionId: response.sessionId },
      }), {
        mode: 0o600, flag: 'wx',
      });
      try {
        await link(staged, join(this.artifacts, operationId));
      } finally {
        await unlink(staged).catch(() => {});
      }
      return { state: 'succeeded', artifactRef: operationId, used: 1 };
    } catch {
      return stopped ? unknownStopped : { state: 'unknown' };
    }
  }

  private async run(prompt: string, work: string, patch: string, control: AdapterControl) {
    const child = spawn('/usr/bin/sandbox-exec', [
      '-p', localProfile(work, this.config), realpathSync(process.execPath), this.config.binary,
      'headless', '--patch', patch, '--json', '-',
    ], {
      cwd: work,
      env: {
        PATH: dirname(process.execPath) + ':/usr/bin:/bin',
        HOME: work, TMPDIR: work, DSH_HOME: join(work, 'dsh'),
        DEEPSEEK_API_KEY: 'fixture-key-only', DEEPSEEK_BASE_URL: this.config.provider.origin,
      },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = control.signal ? AbortSignal.any([control.signal, timeout]) : timeout;
    const stop = () => child.kill('SIGKILL');
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();

    let pending = '', sessionId: string | undefined, completed = false, final: string | undefined, invalid = false, events = 0;
    const closed = new Promise<number | null>(done => {
      child.once('error', () => { invalid = true; });
      child.once('close', (code, bySignal) => done(bySignal ? null : code));
    });
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8').on('data', (bytes: string) => {
      if (invalid) return;
      pending += bytes;
      try {
        let newline: number;
        while ((newline = pending.indexOf('\n')) >= 0) {
          if (newline > maxLine || ++events > maxEvents) throw new Error('DSH event stream exceeded the limit');
          const raw = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          const event = JSON.parse(raw);
          if (event.type === 'session') {
            if (sessionId || typeof event.sessionId !== 'string' || !control.recordSession(event.sessionId)) {
              throw new Error('Unexpected DSH session');
            }
            sessionId = event.sessionId;
          } else if (event.type === 'status' && event.phase === 'turn_end') {
            completed = event.reason?.kind === 'completed';
          } else if (event.type === 'final') {
            if (final !== undefined || typeof event.text !== 'string') throw new Error('Unexpected DSH final response');
            final = event.text;
          } else if (event.type === 'tool_call' || event.type === 'tool_result' || event.type === 'error') {
            throw new Error('Unexpected event in the DSH text profile');
          }
        }
        if (pending.length > maxLine) throw new Error('DSH event line exceeded the limit');
      } catch {
        invalid = true;
        stop();
      }
    });
    child.stdin.end(prompt);
    try {
      const code = await closed;
      if (code === 0 && !signal.aborted && !invalid && sessionId && completed && pending === '' && final !== undefined) {
        return { text: final, sessionId };
      }
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }
}

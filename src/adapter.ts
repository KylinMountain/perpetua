import { client, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';
import { Readable, Writable } from 'node:stream';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { Adapter, AdapterName, Dispatch, Result, Task } from './model.js';

const evidenceLimit = 4 * 1024 * 1024;

async function evidenceFile(task: Task, dispatch: Dispatch): Promise<string> {
  if (await realpath(dispatch.workspace) !== dispatch.workspace) throw new Error('Workspace changed');
  const path = resolve(dispatch.workspace, task.evidencePath);
  const parent = await realpath(dirname(path));
  const within = relative(dispatch.workspace, parent);
  if (within === '..' || within.startsWith('..' + sep) || isAbsolute(within)) {
    throw new Error('Evidence parent is outside the workspace');
  }
  if (parent !== dirname(path)) throw new Error('Evidence parent cannot be a symbolic link');
  return path;
}

export async function checkNewEvidence(task: Task, dispatch: Dispatch): Promise<void> {
  const path = await evidenceFile(task, dispatch);
  const exists = await lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (exists) throw new Error('The evidence path must be absent before dispatch');
}

export async function verify(task: Task, dispatch: Dispatch): Promise<{path: string; sha256: string}> {
  const path = await evidenceFile(task, dispatch);
  if (await realpath(path) !== path) throw new Error('Evidence cannot be a symbolic link');
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > evidenceLimit) throw new Error('Evidence must be a regular file up to 4 MiB');
    const bytes = Buffer.alloc(info.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const { bytesRead } = await file.read(bytes, count, bytes.length - count, count);
      if (!bytesRead) break;
      count += bytesRead;
    }
    if (count !== info.size) throw new Error('Evidence size changed during verification');
    return {path: task.evidencePath, sha256: createHash('sha256').update(bytes.subarray(0, count)).digest('hex')};
  } finally {
    await file.close();
  }
}

const fake: Adapter = {
  async execute(task, dispatch, signal) {
    signal.throwIfAborted();
    const path = await evidenceFile(task, dispatch);
    const file = await open(path, 'wx');
    try {
      await file.writeFile(task.prompt, 'utf8');
    } finally {
      await file.close();
    }
    return {status: 'succeeded', usedUnits: 0, detail: 'Fixture written'};
  },
};

function start(command: string, args: string[], dispatch: Dispatch) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('PERPETUAL_')) delete env[key];
  }
  return spawn(command, args, {
    cwd: dispatch.workspace,
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
}

function termination(child: ChildProcess, signal?: AbortSignal) {
  let killTimer: NodeJS.Timeout | undefined;
  function kill(kind: NodeJS.Signals) {
    try {
      if (child.pid && process.platform !== 'win32') process.kill(-child.pid, kind);
      else child.kill(kind);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
  const stop = () => {
    kill('SIGTERM');
    killTimer ??= setTimeout(() => kill('SIGKILL'), 2000);
    killTimer.unref();
  };
  signal?.addEventListener('abort', stop, {once: true});
  if (signal?.aborted) stop();
  return { stop, dispose() { signal?.removeEventListener('abort', stop); } };
}

const commands = {
  dsh: ['--profile', 'headless', '--json', '-'],
  codex: ['--ask-for-approval', 'never', 'exec', '--json', '--sandbox', 'workspace-write', '-'],
  claude: ['--print', '--output-format', 'json', '--permission-mode', 'dontAsk', '--max-turns', '8'],
};

function processAdapter(command: string, name: keyof typeof commands): Adapter {
  return {
    async execute(task, dispatch, signal, recordSession) {
      if (signal.aborted) return {status: 'cancelled', usedUnits: 0, detail: 'Cancelled before launch'};
      const child = start(command, commands[name], dispatch);
      const guard = termination(child, signal);
      let sessionRef: string | undefined;
      let missingCredential = false;
      let turnEnded = false;
      const lines = createInterface({input: child.stdout});
      lines.on('line', line => {
        if (line.length > 1_000_000) return;
        try {
          const event = JSON.parse(line);
          const id = event.type === 'session' ? event.sessionId
            : event.type === 'thread.started' ? event.thread_id
            : event.type === 'result' && name === 'claude' ? event.session_id
            : undefined;
          if (typeof id === 'string' && /^[a-zA-Z0-9_.-]{1,200}$/.test(id) && id !== sessionRef) {
            sessionRef = id;
            try {
              recordSession(id);
            } catch {
              guard.stop();
            }
          }
          if (event.type === 'status' && event.phase === 'turn_end') {
            turnEnded = event.reason?.kind === 'completed';
            missingCredential = event.reason?.error?.code === 'MISSING_CREDENTIAL';
          }
        } catch {
          // Discard progress lines that are not part of the adapter protocol.
        }
      });
      child.stdin.on('error', () => {});
      return new Promise<Result>(done => {
        child.once('error', (error: NodeJS.ErrnoException) => {
          guard.dispose();
          done({status: 'failed', usedUnits: 0, detail: `Could not start adapter: ${error.code ?? 'spawn error'}`});
        });
        child.once('close', (code, killedBy) => {
          guard.dispose();
          lines.close();
          if (signal.aborted || killedBy) {
            done({status: 'unknown', detail: 'Adapter interrupted; verify external execution before retry', sessionRef});
          } else if (missingCredential) {
            done({status: 'failed', usedUnits: 0, detail: 'DSH provider credentials are missing', sessionRef});
          } else if (code === 0 && name === 'dsh' && !turnEnded) {
            done({status: 'unknown', detail: 'DSH exited without a completed turn', sessionRef});
          } else {
            done({status: code === 0 ? 'succeeded' : 'failed', usedUnits: null, detail: `Adapter exit code ${code}`, sessionRef});
          }
        });
        child.stdin.end(promptFor(task, dispatch));
      });
    },
  };
}

function promptFor(task: Task, dispatch: Dispatch): string {
  return [
    `Goal: ${task.goal}`,
    `Task: ${task.prompt}`,
    `Evidence path in the current workspace: ${task.evidencePath}`,
    `Execution ID: ${dispatch.id}. Work only in the current workspace and do not publish changes.`,
  ].join('\n');
}

function acp(command: string): Adapter {
  return {
    async execute(task, dispatch, signal, recordSession) {
      if (signal.aborted) return {status: 'cancelled', usedUnits: 0, detail: 'Cancelled before launch'};
      const child = start(command, [], dispatch);
      const guard = termination(child);
      let spawnFailed = false;
      child.once('error', () => { spawnFailed = true; });
      child.stdin.on('error', () => {});
      const exited = new Promise<void>(resolveExit => child.once('close', () => resolveExit()));
      const peer = client({name: 'Perpetual'})
        .onRequest(methods.client.session.requestPermission, () => ({outcome: {outcome: 'cancelled'}}))
        .onNotification(methods.client.session.update, () => {})
        // Node's and the SDK's Web Stream declarations differ on the EOF record.
        .connect(ndJsonStream(Writable.toWeb(child.stdin),
          Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>));
      let sessionId: string | undefined;
      let prompting = false;
      let grace: NodeJS.Timeout | undefined;
      const cancel = () => {
        if (!prompting || !sessionId) {
          guard.stop();
          return;
        }
        void peer.agent.notify(methods.agent.session.cancel, {sessionId}).catch(() => {});
        grace = setTimeout(() => guard.stop(), 250);
      };
      signal.addEventListener('abort', cancel, {once: true});
      let result: Result;
      try {
        const init = await peer.agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION, clientCapabilities: {},
        });
        if (init.protocolVersion !== PROTOCOL_VERSION) throw new Error('Unsupported ACP version');
        signal.throwIfAborted();
        const session = await peer.agent.request(methods.agent.session.new, {cwd: dispatch.workspace, mcpServers: []});
        sessionId = session.sessionId;
        if (typeof sessionId !== 'string' || !sessionId) throw new Error('Missing ACP session');
        recordSession(sessionId);
        signal.throwIfAborted();
        prompting = true;
        const reply = await peer.agent.request(methods.agent.session.prompt, {
          sessionId, prompt: [{type: 'text', text: promptFor(task, dispatch)}],
        });
        result = reply.stopReason === 'end_turn'
          ? {status: 'succeeded', usedUnits: null, detail: 'ACP end_turn'}
          : {status: 'unknown', detail: 'ACP stopped without a completed turn'};
      } catch (error) {
        result = !prompting && error instanceof RequestError
          ? {status: 'failed', usedUnits: 0, detail: 'ACP session could not initialize'}
          : {status: 'unknown', detail: 'ACP ended without a verified terminal response'};
      } finally {
        signal.removeEventListener('abort', cancel);
        if (grace) clearTimeout(grace);
        peer.close();
        guard.stop();
        await exited;
      }
      if (spawnFailed) return {status: 'failed', usedUnits: 0, detail: 'Could not start ACP adapter'};
      return signal.aborted ? {status: 'unknown', detail: 'ACP run interrupted'} : result;
    },
  };
}

export function configuredAdapters(env = process.env): Map<AdapterName, Adapter> {
  const adapters = new Map<AdapterName, Adapter>([['fake', fake]]);
  for (const name of ['dsh', 'codex', 'claude', 'acp', 'codex-acp', 'claude-acp'] as const) {
    const command = env[`PERPETUAL_${name.toUpperCase().replace('-', '_')}_BIN`];
    if (!command) continue;
    if (!isAbsolute(command)) throw new Error(`Adapter ${name} requires an absolute executable path`);
    adapters.set(name, name === 'dsh' || name === 'codex' || name === 'claude'
      ? processAdapter(command, name)
      : acp(command));
  }
  return adapters;
}

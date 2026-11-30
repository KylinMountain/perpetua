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

function termination(child: ChildProcess, signal: AbortSignal) {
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
  signal.addEventListener('abort', stop, {once: true});
  if (signal.aborted) stop();
  return { stop, dispose() { signal.removeEventListener('abort', stop); } };
}

function dshAdapter(command: string): Adapter {
  return {
    async execute(task, dispatch, signal, recordSession) {
      if (signal.aborted) return {status: 'cancelled', usedUnits: 0, detail: 'Cancelled before launch'};
      const child = start(command, ['--profile','headless','--json','-'], dispatch);
      const guard = termination(child, signal);
      let sessionRef: string | undefined;
      let missingCredential = false;
      let turnEnded = false;
      const lines = createInterface({input: child.stdout});
      lines.on('line', line => {
        if (line.length > 1_000_000) return;
        try {
          const event = JSON.parse(line);
          const id = event.type === 'session' ? event.sessionId : undefined;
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
          } else if (code === 0 && !turnEnded) {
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

export function configuredAdapters(env = process.env): Map<AdapterName, Adapter> {
  const result = new Map<AdapterName, Adapter>([['fake', fake]]);
  const command = env.PERPETUAL_DSH_BIN;
  if (command) {
    if (!isAbsolute(command)) throw new Error('DSH requires an absolute executable path');
    result.set('dsh', dshAdapter(command));
  }
  return result;
}

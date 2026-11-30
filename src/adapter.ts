import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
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

export function configuredAdapters(): Map<AdapterName, Adapter> {
  return new Map([['fake', fake]]);
}

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { id, workspaceFileSchema, workspaceSnapshotRequestSchema } from './domain.js';
import type { Execution, ExecutionResult, WorkspaceSnapshotRequest } from './domain.js';
import type { LocalNode } from './local-placement.js';

const run = promisify(execFile);
const sandbox = '/usr/bin/sandbox-exec';
const nativeGit = '/Library/Developer/CommandLineTools/usr/bin/git';
const maxBytes = 32_768;
const rejected = { state: 'snapshot_rejected' } as const;
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const artifactSchema = z.strictObject({ revision: z.string(), files: z.array(workspaceFileSchema.extend({
  base64: z.string().max(44_000),
})).min(1).max(8) });

export type WorkspaceSnapshotConfig = { ownerId: string; root: string; git: string };

export function snapshotText(artifact: unknown) {
  const parsed = artifactSchema.parse(artifact);
  const files = parsed.files.map(file => {
    const bytes = Buffer.from(file.base64, 'base64');
    if (bytes.includes(0) || sha(bytes) !== file.sha256) throw new Error('Invalid text snapshot');
    return { path: file.path, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  });
  return JSON.stringify({ revision: parsed.revision, files });
}

export function configuredWorkspaceSnapshot(ownerId: string, directory: string | undefined): WorkspaceSnapshotConfig | undefined {
  if (directory === undefined) return;
  if (process.platform !== 'darwin' || !isAbsolute(directory)) throw new Error('Workspace snapshots require macOS and an absolute root');
  const root = realpathSync(directory);
  if (root === '/' || !lstatSync(root).isDirectory() || !lstatSync(sandbox).isFile() || !lstatSync(nativeGit).isFile()) {
    throw new Error('Workspace snapshots require a bounded directory and the macOS Command Line Tools Git');
  }
  return { ownerId, root, git: realpathSync(nativeGit) };
}

export function workspaceSnapshotNode(node: LocalNode, config?: WorkspaceSnapshotConfig): LocalNode {
  if (!config) return node;
  return now => {
    const offer = node(now);
    const version = createHash('sha256').update(JSON.stringify([offer.capabilityVersion, 'git-snapshot.v1', config.root, config.git])).digest('hex');
    return { ...offer, capabilityVersion: version, taskKinds: [...offer.taskKinds, 'workspaceSnapshot'] };
  };
}

export function snapshotRepository(config: WorkspaceSnapshotConfig | undefined, ownerId: string, repository: string): string | undefined {
  if (!config || config.ownerId !== ownerId || !isAbsolute(repository)) return;
  try {
    const actual = realpathSync(repository);
    const scope = relative(config.root, actual);
    if (actual !== resolve(repository) || isAbsolute(scope) || scope === '..' || scope.startsWith('../')) return;
    const dotGit = join(actual, '.git');
    if (!lstatSync(dotGit).isDirectory() || realpathSync(dotGit) !== dotGit) return;
    return actual;
  } catch { return; }
}

function profile(gitDir: string, git: string) {
  return `(version 1) (allow default)
    (deny file-read-data)
    (allow file-read-data (subpath ${JSON.stringify(gitDir)}) (literal ${JSON.stringify(git)})
      (literal "/") (subpath "/System/Library") (subpath "/usr/lib") (literal "/dev/null")
      (literal "/dev/urandom"))
    (deny file-write*) (allow file-write* (literal "/dev/null"))
    (deny network*) (deny process-fork) (deny process-exec) (allow process-exec (literal ${JSON.stringify(git)}))`;
}

export async function captureWorkspaceSnapshot(directory: string, execution: Execution, config?: WorkspaceSnapshotConfig,
  stopping?: AbortSignal): Promise<ExecutionResult> {
  const parsed = workspaceSnapshotRequestSchema.safeParse(execution.workspaceSnapshot);
  if (!parsed.success || !config) return rejected;
  const spec = parsed.data;
  const repository = snapshotRepository(config, execution.ownerId, spec.repository);
  if (!repository || repository !== spec.repository) return rejected;
  const gitDir = join(repository, '.git');
  const timeout = AbortSignal.timeout(8_000);
  const signal = stopping ? AbortSignal.any([stopping, timeout]) : timeout;
  const read = async (...args: string[]) => {
    const result = await run(sandbox, ['-p', profile(gitDir, config.git), config.git, '--no-replace-objects', '--no-lazy-fetch',
      '--literal-pathspecs', `--git-dir=${gitDir}`, ...args], { cwd: '/', encoding: 'buffer', signal, maxBuffer: maxBytes,
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' } });
    return result.stdout;
  };
  try {
    if ((await read('cat-file', '-t', spec.revision)).toString('ascii').trim() !== 'commit') return rejected;
    const files = [];
    let bytes = 0;
    for (const requested of spec.files) {
      const entry = (await read('ls-tree', '-z', spec.revision, '--', requested.path)).toString('ascii');
      const match = /^(100644|100755) blob ([a-f0-9]{40})\t([^\u0000]+)\u0000$/.exec(entry);
      if (!match || match[3] !== requested.path) return rejected;
      const blob = await read('cat-file', 'blob', match[2]);
      bytes += blob.length;
      if (bytes > maxBytes || sha(blob) !== requested.sha256) return rejected;
      files.push({ ...requested, base64: blob.toString('base64') });
    }
    signal.throwIfAborted();
    const artifactRef = id.parse(execution.operationId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(join(directory, artifactRef), JSON.stringify({ workspaceSnapshot: { revision: spec.revision, files } }),
      { flag: 'wx', mode: 0o600 });
    return { state: 'succeeded', artifactRef, used: 1 };
  } catch { return signal.aborted ? { state: 'unknown' } : rejected; }
}

export function verifiedWorkspaceSnapshot(artifact: unknown, expected: WorkspaceSnapshotRequest): boolean {
  const parsed = artifactSchema.safeParse(artifact);
  if (!parsed.success || parsed.data.revision !== expected.revision || parsed.data.files.length !== expected.files.length) return false;
  let bytes = 0;
  return parsed.data.files.every((file, index) => {
    const raw = Buffer.from(file.base64, 'base64');
    bytes += raw.length;
    return bytes <= maxBytes && file.path === expected.files[index].path && file.sha256 === expected.files[index].sha256
      && raw.toString('base64') === file.base64 && sha(raw) === file.sha256;
  });
}

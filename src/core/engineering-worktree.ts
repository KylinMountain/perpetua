import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const exec = promisify(execFile);
async function git(root: string, args: string[]) {
  const { stdout } = await exec('git', ['--no-optional-locks', '-C', root, ...args], { timeout: 30_000, maxBuffer: 4_000_000 });
  return stdout.trimEnd();
}

export async function worktreeBase(root: string) {
  const top = await git(root, ['rev-parse','--show-toplevel']).catch(() => null);
  if (!top || await realpath(top) !== await realpath(root)) return;
  return await git(root, ['rev-parse','--verify','HEAD^{commit}']).catch(() => undefined);
}

// Recover a previously allocated worktree only when Git still associates it with this repository.
export async function prepareWorktree(root: string, path: string, base: string, allowCreate: boolean) {
  const info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (!info) {
    if (!allowCreate) throw new Error('执行工作区缺失，请先核对已有交付。');
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await git(root, ['worktree','add','--detach',path,base]);
  }
  if (info && (!info.isDirectory() || info.isSymbolicLink())) throw new Error('工作区路径已被替换');
  const canonical = await realpath(path);
  const registered = (await git(root,['worktree','list','--porcelain','-z'])).split('\0').includes('worktree ' + canonical);
  if (!registered || resolve(await git(path,['rev-parse','--show-toplevel'])) !== canonical) throw new Error('工作区不属于原项目');
  return canonical;
}

export async function engineeringArtifact(root: string, base: string) {
  const [commit, changes, files] = await Promise.all([
    git(root, ['rev-parse','--verify','HEAD']),
    git(root, ['diff','--stat',base,'--']),
    git(root, ['status','--short','--untracked-files=normal']),
  ]);
  return JSON.stringify({ workspace: root, base, commit, changes: changes.slice(0,4000), files: files.slice(0,4000) });
}

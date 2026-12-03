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

// The branch new work should start from: the one origin/HEAD names, else main or master; the local branch when there
// is one, since that is what the Owner sees. undefined when the repository has none of these.
export async function defaultBranch(root: string) {
  const remote = await git(root, ['symbolic-ref','--short','-q','refs/remotes/origin/HEAD']).catch(() => '');
  const names = [...(remote ? [remote.replace(/^origin\//, '')] : []), 'main', 'master'];
  for (const name of names) {
    for (const ref of ['refs/heads/' + name, 'refs/remotes/origin/' + name]) {
      const commit = await git(root, ['rev-parse','--verify','-q',ref + '^{commit}']).catch(() => '');
      if (commit) return { name, commit };
    }
  }
}

export async function currentBranch(root: string) {
  return await git(root, ['symbolic-ref','--short','-q','HEAD']).catch(() => '') || undefined;
}

// The top of the checkout a directory belongs to, when it is a linked worktree of `root` rather than `root` itself.
export async function linkedCheckout(root: string, path: string) {
  const [top, common] = await Promise.all([git(path, ['rev-parse','--show-toplevel']), git(path, ['rev-parse','--path-format=absolute','--git-common-dir'])])
    .catch(() => ['', '']);
  const rootCommon = await git(root, ['rev-parse','--path-format=absolute','--git-common-dir']).catch(() => '');
  if (!top || !common || common !== rootCommon) return;
  const real = await realpath(top);
  return real === await realpath(root) ? undefined : real;
}

// Files the Owner (or another agent) has changed in the checkout and not committed yet. undefined: not a Git checkout.
export async function uncommittedFiles(root: string) {
  const status = await git(root, ['status','--porcelain','--untracked-files=normal']).catch(() => undefined);
  return status === undefined ? undefined : status.split('\n').filter(Boolean).length;
}

// Recover a previously allocated worktree only when Git still associates it with this repository.
export async function prepareWorktree(root: string, path: string, base: string, allowCreate: boolean, branch?: string) {
  const info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (!info) {
    if (!allowCreate) throw new Error('执行工作区缺失，请先核对已有交付。');
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await git(root, ['worktree','add',...(branch ? ['-b',branch] : ['--detach']),path,base]);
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

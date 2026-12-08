import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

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

// The top of the checkout a directory belongs to, when it is a linked worktree of `root` rather than `root` itself.
export async function linkedCheckout(root: string, path: string) {
  const [top, common] = await Promise.all([git(path, ['rev-parse','--show-toplevel']), git(path, ['rev-parse','--path-format=absolute','--git-common-dir'])])
    .catch(() => ['', '']);
  const rootCommon = await git(root, ['rev-parse','--path-format=absolute','--git-common-dir']).catch(() => '');
  if (!top || !common || common !== rootCommon) return;
  const real = await realpath(top);
  return real === await realpath(root) ? undefined : real;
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

/** Where a ticket's worktree lives: inside the project, like Claude Code's own worktrees, so every agent's session for
 * the ticket belongs to the project. The directory ignores itself, so the project's status never shows it. */
export const ticketWorktreeDirectory = '.worktrees';
export function ticketWorktreePath(root: string, key: string) { return join(root, ticketWorktreeDirectory, key); }

async function hasRef(root: string, ref: string) {
  return Boolean(await git(root, ['rev-parse','--verify','-q',ref + '^{commit}']).catch(() => ''));
}

// A missing worktree is created at its fixed path: the first time, or again for a ticket reopened after its worktree
// was removed. The ticket's branch comes back from where it still exists (local, then origin); otherwise the work starts
// fresh from the default branch, which by then holds what was merged.
async function addWorktree(root: string, path: string, base: string, branch?: string) {
  if (!branch) return git(root, ['worktree','add','--detach',path,base]);
  if (await hasRef(root, 'refs/heads/' + branch)) return git(root, ['worktree','add',path,branch]);
  if (await hasRef(root, 'refs/remotes/origin/' + branch)) return git(root, ['worktree','add','-b',branch,path,'origin/' + branch]);
  return git(root, ['worktree','add','-b',branch,path,base]);
}

export async function prepareTicketWorkspace(root: string, key: string, base: string, allowCreate: boolean, branch?: string) {
  if (!/^[A-Z]{2,5}-\d{5,}$/.test(key)) throw new Error('工单工作区的编号无效');
  const parent = join(root, ticketWorktreeDirectory), path = join(parent, key);
  if (allowCreate) await mkdir(parent, { recursive: true, mode: 0o700 });
  const folder = await lstat(parent).catch(() => null);
  if (!folder?.isDirectory() || await realpath(parent) !== parent) throw new Error('工单工作区的父目录缺失或已被替换');
  if (allowCreate) {
    // Keep ticket worktrees out of the project's status and commits, and refuse to create one Git would not ignore.
    await writeFile(join(parent, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 })
      .catch(error => { if (error.code !== 'EEXIST') throw error; });
    if (!await git(root, ['check-ignore','--',path + '/']).catch(() => ''))
      throw new Error('项目未忽略工单工作区，请检查 ' + ticketWorktreeDirectory + '/ 的 Git 忽略规则');
  }
  const info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (!info) {
    if (!allowCreate) throw new Error('执行工作区缺失，请先核对已有交付。');
    await git(root, ['worktree','prune']).catch(() => undefined);
    await addWorktree(root, path, base, branch);
  }
  return prepareWorktree(root, path, base, false, branch);
}

/** The default branch as the remote has it now: a PR merged on GitHub is there even when the local branch is behind.
 * Falls back to the local branch when there is no remote or it cannot be reached. */
export async function freshDefaultBranch(root: string) {
  const local = await defaultBranch(root);
  if (!local) return;
  await git(root, ['fetch','-q','origin',local.name]).catch(() => undefined);
  const remote = await git(root, ['rev-parse','--verify','-q','refs/remotes/origin/' + local.name + '^{commit}']).catch(() => '');
  return remote ? { name: 'origin/' + local.name, commit: remote } : local;
}

// Whether the default branch already holds everything this checkout changed: merging it in changes nothing. This is how
// a squash-merged PR is recognised after its head branch was deleted; a commit made after the PR still shows up.
async function containedInDefault(root: string, checkout: string) {
  const target = await freshDefaultBranch(root);
  if (!target) return false;
  const merged = await git(checkout, ['merge-tree','--write-tree',target.commit,'HEAD']).catch(() => '');
  const tree = await git(root, ['rev-parse',target.commit + '^{tree}']).catch(() => '');
  return Boolean(tree) && merged.split('\n')[0] === tree;
}

/** Removes a closed ticket's worktree when nothing in it would be lost: no uncommitted or untracked files, and every
 * commit either on a remote or already in the default branch (a squash-merged PR). Its local branch goes with it under
 * the same rule. Anything else keeps the worktree and says why. */
export async function removeTicketWorktree(root: string, path: string, stillClosed: () => boolean = () => true):
  Promise<{ removed: true } | { removed: false; reason: string }> {
  const info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (!info) {
    await git(root, ['worktree','prune']).catch(() => undefined);
    return { removed: true };
  }
  const canonical = info.isDirectory() && !info.isSymbolicLink() ? await realpath(path) : '';
  const linked = canonical && (await git(root, ['worktree','list','--porcelain','-z']).catch(() => ''))
    .split('\0').includes('worktree ' + canonical);
  if (!linked || canonical === await realpath(root)) return { removed: false, reason: '不是这个项目登记的 worktree' };
  const status = await git(canonical, ['status','--porcelain','--untracked-files=normal']).catch(() => undefined);
  if (status === undefined) return { removed: false, reason: '读不到 Git 状态' };
  const dirty = status.split('\n').filter(Boolean).length;
  if (dirty) return { removed: false, reason: dirty + ' 个文件没提交' };
  const branch = await git(canonical, ['symbolic-ref','--short','-q','HEAD']).catch(() => '');
  const unpushed = Number(await git(canonical, ['rev-list','--count','HEAD','--not','--remotes']).catch(() => 'NaN'));
  if (!Number.isFinite(unpushed)) return { removed: false, reason: '读不到提交记录' };
  if (unpushed && !await containedInDefault(root, canonical)) return { removed: false, reason: unpushed + ' 个提交还没推送' };
  // The checks above took a while; the ticket may have been reopened meanwhile.
  if (!stillClosed()) return { removed: false, reason: '工单已重开' };
  await git(root, ['worktree','remove',canonical]);
  if (branch) await git(root, ['branch','-D',branch]).catch(() => undefined);
  return { removed: true };
}

export async function engineeringArtifact(root: string, base: string) {
  const [commit, changes, files] = await Promise.all([
    git(root, ['rev-parse','--verify','HEAD']),
    git(root, ['diff','--stat',base,'--']),
    git(root, ['status','--short','--untracked-files=normal']),
  ]);
  return JSON.stringify({ workspace: root, base, commit, changes: changes.slice(0,4000), files: files.slice(0,4000) });
}

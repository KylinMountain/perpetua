import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readlink, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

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

/** The project's linked worktrees (not the main checkout), as real paths; empty when Git cannot list them. */
export async function linkedWorktrees(root: string) {
  const listed = await git(root, ['worktree','list','--porcelain']).catch(() => '');
  const paths = listed.split('\n').filter(line => line.startsWith('worktree ')).map(line => line.slice(9)).slice(1);
  return new Set(await Promise.all(paths.map(path => realpath(path).catch(() => path))));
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

// Whether `ref` adds nothing to `target`: merging it in leaves target's tree as it is. This recognises a squash-merged
// branch, whose commits are not ancestors of the default branch; a commit made after the PR still shows up.
async function holds(root: string, target: string, ref: string) {
  const merged = await git(root, ['merge-tree','--write-tree',target,ref]).catch(() => '');
  const tree = await git(root, ['rev-parse',target + '^{tree}']).catch(() => '');
  return Boolean(tree) && merged.split('\n')[0] === tree;
}

// Where the ticket's branch still is: local first, else origin as it is now. A cached origin ref is trusted only when
// the remote still has the branch (GitHub deletes it after a merge) or the remote cannot be reached.
async function ticketBranchSource(root: string, branch: string) {
  if (await hasRef(root, 'refs/heads/' + branch)) return branch;
  const listed = await git(root, ['ls-remote','--exit-code','--heads','origin',branch]).then(() => true)
    .catch(error => (error as { code?: unknown }).code === 2 ? false : undefined);
  if (listed === false) return undefined;
  if (listed) await git(root, ['fetch','-q','origin','+refs/heads/' + branch + ':refs/remotes/origin/' + branch]).catch(() => undefined);
  return await hasRef(root, 'refs/remotes/origin/' + branch) ? 'origin/' + branch : undefined;
}

// A missing worktree is created at its fixed path: the first time, or again for a ticket reopened after its worktree
// was removed. The work comes back from the ticket's branch (local, or origin when the remote still has it), else from
// the commit recorded when the worktree was removed (it may have been pushed to another remote only). Work the default
// branch already holds restarts from `base`, so a follow-up PR does not carry the merged changes again.
async function addWorktree(root: string, path: string, base: string, branch?: string, head?: string) {
  const unmerged = async (ref: string | undefined) => Boolean(ref) && await hasRef(root, ref!) && !await holds(root, base, ref!);
  if (!branch) return git(root, ['worktree','add','--detach',path,await unmerged(head) ? head! : base]);
  const source = await ticketBranchSource(root, branch);
  const delivered = await unmerged(head);
  // A branch is the place to continue only when it has what was delivered; an older copy of it (pushed before the
  // later commits went elsewhere) gives way to the recorded commit.
  const usable = source && await unmerged(source) && (!delivered
    || await git(root, ['merge-base','--is-ancestor',head!,source]).then(() => true, () => false));
  if (usable && source === branch) return git(root, ['worktree','add',path,branch]);
  if (usable) return git(root, ['worktree','add','-b',branch,path,source!]);
  return git(root, ['worktree','add','-B',branch,path,delivered ? head! : base]);
}

export async function prepareTicketWorkspace(root: string, key: string, base: string, allowCreate: boolean, branch?: string,
  head?: string) {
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
    await addWorktree(root, path, base, branch, head);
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

// Whether the default branch already holds everything this checkout changed (a squash-merged PR).
async function containedInDefault(root: string, checkout: string) {
  const target = await freshDefaultBranch(root);
  const head = await git(checkout, ['rev-parse','HEAD']).catch(() => '');
  return Boolean(target && head) && holds(root, target!.commit, head);
}

/** Removes a closed ticket's worktree when nothing in it would be lost: no uncommitted or untracked files, and every
 * commit either on a remote or already in the default branch (a squash-merged PR). Its local branch goes with it under
 * the same rule. Anything else keeps the worktree and says why. */
export async function removeTicketWorktree(root: string, path: string, stillClosed: () => boolean = () => true):
  Promise<{ removed: true; branch?: string; head?: string } | { removed: false; reason: string }> {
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
  // The branch the agent actually ended on (it may have switched) and its commit: a reopened ticket comes back there,
  // not on the branch it was first given, even when that commit was pushed only to another remote.
  const head = await git(canonical, ['rev-parse','HEAD']).catch(() => '');
  await git(root, ['worktree','remove',canonical]);
  if (branch) await git(root, ['branch','-D',branch]).catch(() => undefined);
  return { removed: true, ...(branch ? { branch } : {}), ...(head ? { head } : {}) };
}

export type EngineeringWorktreeBaseline = { workspace: string; head: string; files: Array<[string, string]> };

async function worktreePaths(root: string, base: string) {
  const lists = await Promise.all([
    git(root, ['diff','--name-only','--no-renames','--no-ext-diff','--no-textconv','-z',base,'--']),
    git(root, ['ls-files','--others','--exclude-standard','-z','--']),
  ]);
  const paths = [...new Set(lists.flatMap(list => list.split('\0').filter(Boolean)))].sort();
  if (paths.length > 20_000) throw new Error('交付文件过多，无法列出改动');
  return paths;
}

async function fileFingerprints(root: string, names: string[]) {
  let bytes = 0;
  const fingerprints = new Map<string, string>();
  for (const name of names) {
    const path = resolve(root,name), rel = relative(root,path);
    if (!rel || rel === '..' || rel.startsWith('..'+sep) || isAbsolute(rel) || isAbsolute(name))
      throw new Error('Git 交付文件路径超出工作区');
    // Do not follow a worktree entry into a different directory. A symlink's own target string is evidence,
    // not permission to read the target. Check the canonical parent even for a symlink.
    const parent = dirname(path);
    const actualParent = await realpath(parent).catch(error => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      return null;
    });
    if (!actualParent) { fingerprints.set(name,'missing'); continue; }
    if (actualParent !== parent) throw new Error('Git 交付文件的父目录被替换');
    const info = await lstat(path).catch(error => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      return null;
    });
    if (!info) { fingerprints.set(name,'missing'); continue; }
    if (info.isSymbolicLink()) fingerprints.set(name, 'symlink:' + createHash('sha256').update(await readlink(path)).digest('hex'));
    else if (info.isDirectory()) fingerprints.set(name, 'tree:' + await git(path,['rev-parse','--verify','HEAD']).catch(()=>'directory'));
    else if (info.isFile()) {
      bytes += info.size;
      if (info.size > 64 * 1024 * 1024 || bytes > 256 * 1024 * 1024) throw new Error('Git 交付文件超过改动清单大小限制');
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const same = async () => {
          const stat = await handle.stat();
          return stat.isFile() && stat.dev===info.dev && stat.ino===info.ino && stat.size===info.size && stat.mtimeMs===info.mtimeMs;
        };
        if (!await same()) throw new Error('Git 交付文件在读取时被替换');
        const content = Buffer.alloc(info.size);
        let offset = 0;
        while (offset < content.length) {
          const { bytesRead } = await handle.read(content,offset,content.length-offset,offset);
          if (!bytesRead) throw new Error('Git 交付文件在读取时被改动');
          offset += bytesRead;
        }
        if (!await same()) throw new Error('Git 交付文件在读取时被改动');
        fingerprints.set(name, 'file:' + info.mode + ':' + createHash('sha256').update(content).digest('hex'));
      } finally { await handle.close(); }
    } else throw new Error('Git 交付包含无法验证的特殊文件');
  }
  return fingerprints;
}

/** Pin the main checkout's HEAD and real content of already-dirty paths before dispatch. A reused main checkout
 * must not report an unrelated untracked/modified file as the new attempt's work. */
export async function engineeringWorktreeBaseline(path: string): Promise<EngineeringWorktreeBaseline | undefined> {
  const workspace = await realpath(path), head = await worktreeBase(workspace);
  if (!head) return;
  const files = await fileFingerprints(workspace,await worktreePaths(workspace,head));
  return { workspace,head,files:[...files] };
}

export async function engineeringArtifact(root: string, base: string, baseline?: EngineeringWorktreeBaseline) {
  const [commit, changes, files] = await Promise.all([
    git(root, ['rev-parse','--verify','HEAD']),
    git(root, ['diff','--stat','--no-ext-diff','--no-textconv',base,'--']),
    git(root, ['status','--short','--untracked-files=normal']),
  ]);
  let changedPaths: string[];
  if (baseline?.workspace === await realpath(root)) {
    const before = new Map(baseline.files);
    const after = await worktreePaths(baseline.workspace,baseline.head);
    const now = await fileFingerprints(baseline.workspace,[...new Set([...before.keys(),...after])]);
    changedPaths = [...new Set([...before.keys(),...after])].filter(path => now.get(path) !== before.get(path)).sort();
  } else changedPaths = await worktreePaths(root,base);
  return JSON.stringify({ workspace: root, base, commit, changes: changes.slice(0,4000), files: files.slice(0,4000), changedPaths });
}

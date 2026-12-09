import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function workspaceGit(workspace: string, args: string[], signal?: AbortSignal) {
  try {
    const { stdout } = await exec('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', workspace, ...args],
      { signal, timeout: 10_000, maxBuffer: 1_000_000 });
    return args.includes('-z') ? stdout : stdout.trim();
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

/** Content identity includes uncommitted and untracked source, not only HEAD or diff statistics. */
export async function engineeringArtifactDigest(workspace: string, signal?: AbortSignal, excludedPaths:string[] = []) {
  const hash = createHash('sha256');
  const listing = await workspaceGit(workspace, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], signal);
  let names: string[];
  if (listing !== null) names = [...new Set(listing.split('\0').filter(Boolean))].sort();
  else {
    names = [];
    const walk = async (directory: string) => {
      for (const entry of await readdir(join(workspace, directory), { withFileTypes: true })) {
        if (['.git', 'node_modules'].includes(entry.name) || /\.(sqlite|db)(-wal|-shm)?$/.test(entry.name)) continue;
        const name = join(directory, entry.name);
        if (entry.isDirectory()) await walk(name); else names.push(name);
        if (names.length > 20_000) throw new Error('交付文件过多，无法记录交付版本');
      }
    };
    await walk('');
    names.sort();
  }
  if (names.length > 20_000) throw new Error('交付文件过多，无法记录交付版本');
  hash.update((await workspaceGit(workspace, ['rev-parse', '--verify', 'HEAD'], signal)) ?? 'no-commit');
  let bytes = 0;
  for (const name of names) {
    if (excludedPaths.some(path => name === path || name.startsWith(path + '/'))) continue;
    signal?.throwIfAborted();
    const path = join(workspace, name);
    const info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    hash.update(JSON.stringify([name, info?.mode ?? null]));
    if (!info) continue;
    if (info.isSymbolicLink()) hash.update(await readlink(path));
    else if (info.isFile()) {
      bytes += info.size;
      if (bytes > 512 * 1024 * 1024 || info.size > 64 * 1024 * 1024) throw new Error('交付文件超过交付快照大小限制');
      hash.update(createHash('sha256').update(await readFile(path)).digest());
    } else if (info.isDirectory()) hash.update((await workspaceGit(path, ['rev-parse', '--verify', 'HEAD'], signal)) ?? 'directory');
    else throw new Error('交付包含无法冻结的特殊文件');
  }
  return hash.digest('hex');
}

/** Compatibility for synchronous approval callers. Production UI uses the async verifier. */
export function engineeringArtifactDigestSync(workspace:string, excludedPaths:string[] = []) {
  const git = (args:string[]) => {
    try { const output=execFileSync('git',['--no-optional-locks','-c','core.fsmonitor=false','-C',workspace,...args],
      {encoding:'utf8',timeout:10_000,maxBuffer:1_000_000,stdio:['ignore','pipe','pipe']});
      return args.includes('-z') ? output : output.trim(); } catch { return null; }
  };
  const hash=createHash('sha256');
  const listing=git(['ls-files','-z','--cached','--others','--exclude-standard']);
  let names:string[];
  if(listing !== null) names=[...new Set(listing.split('\0').filter(Boolean))].sort();
  else {
    names=[];
    const walk=(directory:string) => {
      for(const entry of readdirSync(join(workspace,directory),{withFileTypes:true})) {
        if(['.git','node_modules'].includes(entry.name) || /\.(sqlite|db)(-wal|-shm)?$/.test(entry.name)) continue;
        const name=join(directory,entry.name);
        if(entry.isDirectory()) walk(name); else names.push(name);
        if(names.length>20_000) throw new Error('交付文件过多，无法记录交付版本');
      }
    };
    walk(''); names.sort();
  }
  if(names.length>20_000) throw new Error('交付文件过多，无法记录交付版本');
  hash.update(git(['rev-parse','--verify','HEAD']) ?? 'no-commit');
  let bytes=0;
  for(const name of names) {
    if(excludedPaths.some(path => name === path || name.startsWith(path + '/'))) continue;
    const path=join(workspace,name);
    let info:ReturnType<typeof lstatSync>|null;
    try { info=lstatSync(path); } catch(error) { if((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; info=null; }
    hash.update(JSON.stringify([name,info?.mode ?? null]));
    if(!info) continue;
    if(info.isSymbolicLink()) hash.update(readlinkSync(path));
    else if(info.isFile()) {
      bytes+=info.size;
      if(bytes>512*1024*1024 || info.size>64*1024*1024) throw new Error('交付文件超过交付快照大小限制');
      hash.update(createHash('sha256').update(readFileSync(path)).digest());
    } else if(info.isDirectory()) {
      try { hash.update(execFileSync('git',['--no-optional-locks','-C',path,'rev-parse','--verify','HEAD'],{encoding:'utf8',timeout:10_000,stdio:['ignore','pipe','pipe']}).trim()); }
      catch { hash.update('directory'); }
    } else throw new Error('交付包含无法冻结的特殊文件');
  }
  return hash.digest('hex');
}

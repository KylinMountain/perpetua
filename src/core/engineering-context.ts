import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import type { AgentKind } from './agents.js';
import type { Continuation } from './project-discovery.js';
import { planningMemories } from './project-memory.js';
import type { EmployeeSnapshot } from './employee-team.js';

const exec = promisify(execFile);

export type PreviousEngineeringAttempt = {
  sourceRef: string;
  attempt: number; agent: string; sessionId: string | null; resultingSessionId: string | null;
  state: string; evidence: unknown;
};

async function git(workspace: string, args: string[], signal?: AbortSignal) {
  try {
    const { stdout } = await exec('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', workspace, ...args],
      { signal, timeout: 10_000, maxBuffer: 1_000_000 });
    return args.includes('-z') ? stdout : stdout.trim();
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

// A new or resumed session receives the same bounded, source-labelled project state. This reads metadata,
// commitments and governed memory, not the contents of other agents' conversation files.
export async function engineeringContext(db: DatabaseSync, ownerId: string, projectId: string, workspace: string,
  selection: Continuation, agent: AgentKind, previousAttempt: PreviousEngineeringAttempt | null, now: number,
  signal?: AbortSignal, employee?: EmployeeSnapshot | null) {
  const project = db.prepare('SELECT id,title,purpose,version FROM projects WHERE owner_id=? AND id=?')
    .get(ownerId, projectId) as { id: string; title: string; purpose: string | null; version: number } | undefined;
  if (!project) throw new Error('项目不存在，无法建立工程上下文');
  const [head, branch, status, recent] = await Promise.all([
    git(workspace, ['rev-parse', '--verify', 'HEAD'], signal),
    git(workspace, ['branch', '--show-current'], signal),
    git(workspace, ['status', '--porcelain'], signal),
    git(workspace, ['log', '-4', '--format=%h %s'], signal),
  ]);
  signal?.throwIfAborted();
  const goals = db.prepare(`SELECT id,title,baseline,target,version FROM goals WHERE owner_id=? AND project_id=?
    ORDER BY updated_at DESC,id LIMIT 6`).all(ownerId, projectId).map(row => ({ id: String(row.id),
    version: Number(row.version), title: String(row.title).slice(0, 200), baseline: String(row.baseline).slice(0, 400),
    target: String(row.target).slice(0, 400) }));
  const commitments = db.prepare(`SELECT id,goal_id AS goalId,deliverable,due_at AS dueAt FROM commitments
    WHERE owner_id=? AND project_id=? AND evaluation_id IS NULL ORDER BY due_at,id LIMIT 8`)
    .all(ownerId, projectId).map(row => ({ id: String(row.id), goalId: String(row.goalId),
      deliverable: String(row.deliverable).slice(0, 300), dueAt: Number(row.dueAt) }));
  const memories = planningMemories(db, { ownerId, projectId }, now).slice(0, 8)
    .map(memory => ({ ...memory, text: memory.text.slice(0, 400) }));
  const reports = db.prepare(`SELECT report_id,body FROM department_reports WHERE owner_id=? AND project_id=?
    AND superseded_at IS NULL ORDER BY sequence DESC LIMIT 4`).all(ownerId, projectId).map(row => {
    const body = JSON.parse(String(row.body)) as { kind: string; summary: string; evidenceRefs: string[] };
    return { reportId: String(row.report_id), kind: body.kind, summary: body.summary.slice(0, 300), evidenceRefs: body.evidenceRefs };
  });
  const snapshot = {
    capturedAt: now, project: { ...project, purpose: project.purpose?.slice(0, 600) ?? null, workspace },
    session: { ...selection, agent },
    git: { head, branch, status: status?.slice(0, 2000) ?? null, recent: recent?.slice(0, 1000) ?? null },
    goals, commitments, memories, reports, previousAttempt, employee: employee ?? null,
    sources: [
      `project:${projectId}@${project.version}`, ...(head ? [`git:${head}`] : []),
      ...goals.map(goal => `goal:${goal.id}@${goal.version}`), ...commitments.map(item => `commitment:${item.id}`),
      ...memories.map(memory => `memory:${memory.memoryId}:${memory.evidenceDigest}`),
      ...reports.map(report => `department-report:${report.reportId}`),
    ],
  };
  return { ...snapshot, digest: createHash('sha256').update(JSON.stringify(snapshot)).digest('hex') };
}

export type EngineeringContext = Awaited<ReturnType<typeof engineeringContext>>;

/** Content identity includes uncommitted and untracked source, not only HEAD or diff statistics. */
export async function engineeringArtifactDigest(workspace: string, signal?: AbortSignal, excludedPaths:string[] = []) {
  const hash = createHash('sha256');
  const listing = await git(workspace, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], signal);
  let names: string[];
  if (listing !== null) names = [...new Set(listing.split('\0').filter(Boolean))].sort();
  else {
    names = [];
    const walk = async (directory: string) => {
      for (const entry of await readdir(join(workspace, directory), { withFileTypes: true })) {
        if (['.git', 'node_modules'].includes(entry.name) || /\.(sqlite|db)(-wal|-shm)?$/.test(entry.name)) continue;
        const name = join(directory, entry.name);
        if (entry.isDirectory()) await walk(name); else names.push(name);
        if (names.length > 20_000) throw new Error('交付文件过多，无法冻结验收版本');
      }
    };
    await walk('');
    names.sort();
  }
  if (names.length > 20_000) throw new Error('交付文件过多，无法冻结验收版本');
  hash.update((await git(workspace, ['rev-parse', '--verify', 'HEAD'], signal)) ?? 'no-commit');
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
      if (bytes > 512 * 1024 * 1024 || info.size > 64 * 1024 * 1024) throw new Error('交付文件超过验收快照大小限制');
      hash.update(createHash('sha256').update(await readFile(path)).digest());
    } else if (info.isDirectory()) hash.update((await git(path, ['rev-parse', '--verify', 'HEAD'], signal)) ?? 'directory');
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
        if(names.length>20_000) throw new Error('交付文件过多，无法冻结验收版本');
      }
    };
    walk(''); names.sort();
  }
  if(names.length>20_000) throw new Error('交付文件过多，无法冻结验收版本');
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
      if(bytes>512*1024*1024 || info.size>64*1024*1024) throw new Error('交付文件超过验收快照大小限制');
      hash.update(createHash('sha256').update(readFileSync(path)).digest());
    } else if(info.isDirectory()) {
      try { hash.update(execFileSync('git',['--no-optional-locks','-C',path,'rev-parse','--verify','HEAD'],{encoding:'utf8',timeout:10_000,stdio:['ignore','pipe','pipe']}).trim()); }
      catch { hash.update('directory'); }
    } else throw new Error('交付包含无法冻结的特殊文件');
  }
  return hash.digest('hex');
}

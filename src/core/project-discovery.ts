import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

const run = promisify(execFile);

export type DiscoveryTool = 'codex' | 'claude' | 'dsh';
export type DiscoverySource = { tool: DiscoveryTool; sessions: number; lastActiveAt: number | null };
export type DiscoveredWorkspace = {
  workspace: string; title: string; lastActiveAt: number | null; sources: DiscoverySource[];
  git: { remote: string | null; branch: string | null } | null;
};
export type DiscoveredProject = DiscoveredWorkspace & { suggestedProjectId: string; registeredProjectId: string | null };
export type Discovery = { workspaces: DiscoveredWorkspace[]; unavailable: { tool: DiscoveryTool; reason: string }[] };
export type GitInfo = { root: string; remote: string | null; branch: string | null };
export type DiscoveryOptions = {
  home: string;
  dshHome?: string;
  /** Directories whose contents are never projects. Defaults to the system temporary directories. */
  temporaryRoots?: string[];
  git?: (path: string) => Promise<GitInfo | undefined>;
};

type Sighting = { tool: DiscoveryTool; path: string; sessions: number; at: number | null };

const maxHeaderBytes = 256 * 1024;
const maxWorkspaces = 500;

function newest(values: (number | null)[]) {
  const known = values.filter((value): value is number => value !== null && Number.isFinite(value));
  return known.length ? Math.max(...known) : null;
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function codexSightings(home: string): Sighting[] {
  const directory = join(home, '.codex');
  const databases = readdirSync(directory).map(name => /^state_(\d+)\.sqlite$/.exec(name))
    .filter(match => match !== null).sort((a, b) => Number(b[1]) - Number(a[1]));
  if (!databases.length) throw new Error('state_not_found');
  const db = new DatabaseSync(join(directory, databases[0][0]), { readOnly: true });
  try {
    db.exec('PRAGMA query_only=1');
    const rows = db.prepare(`SELECT cwd, count(*) AS sessions, max(updated_at) AS at FROM threads
      WHERE archived=0 AND cwd<>'' GROUP BY cwd`).all();
    return rows.map(row => ({ tool: 'codex' as const, path: String(row.cwd), sessions: Number(row.sessions),
      // Codex stores thread timestamps in seconds.
      at: row.at === null ? null : Number(row.at) * 1000 }));
  } finally { db.close(); }
}

function sessionCwd(file: string): string | undefined {
  const handle = openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(maxHeaderBytes);
    const size = readSync(handle, buffer, 0, buffer.length, 0);
    for (const line of buffer.subarray(0, size).toString('utf8').split('\n')) {
      if (!line.includes('"cwd"')) continue;
      try {
        const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd;
        if (typeof cwd === 'string') return cwd;
      } catch { /* A truncated final line is expected. */ }
    }
  } finally { closeSync(handle); }
  return undefined;
}

function claudeSightings(home: string): Sighting[] {
  const sightings: Sighting[] = [];
  const projects = join(home, '.claude', 'projects');
  if (existsSync(projects)) {
    for (const entry of readdirSync(projects, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const directory = join(projects, entry.name);
      const sessions = readdirSync(directory).filter(name => name.endsWith('.jsonl'))
        .map(name => ({ file: join(directory, name), at: statSync(join(directory, name)).mtimeMs }))
        .sort((a, b) => b.at - a.at);
      const path = sessions.map(session => sessionCwd(session.file)).find(cwd => cwd !== undefined);
      if (path) sightings.push({ tool: 'claude', path, sessions: sessions.length, at: sessions[0]?.at ?? null });
    }
  }
  const config = join(home, '.claude.json');
  if (!existsSync(projects) && !existsSync(config)) throw new Error('state_not_found');
  if (existsSync(config)) {
    const known = (readJson(config) as { projects?: Record<string, unknown> }).projects ?? {};
    for (const path of Object.keys(known)) sightings.push({ tool: 'claude', path, sessions: 0, at: null });
  }
  return sightings;
}

function dshSightings(dshHome: string): Sighting[] {
  const sightings: Sighting[] = [];
  const storages = join(dshHome, 'storages');
  const workspaceFile = join(storages, 'workspace.json');
  const cacheFile = join(storages, 'session_projcache.json');
  if (!existsSync(workspaceFile) && !existsSync(cacheFile)) throw new Error('state_not_found');
  const listed = new Set<string>();
  if (existsSync(workspaceFile)) {
    const tables = (readJson(workspaceFile) as { tables?: { workspaces?: Record<string, unknown> } }).tables;
    for (const value of Object.values(tables?.workspaces ?? {})) {
      const workspace = value as { path?: unknown; sessionIds?: unknown; updatedAt?: unknown };
      if (typeof workspace.path !== 'string') continue;
      const sessions = Array.isArray(workspace.sessionIds) ? workspace.sessionIds.filter(item => typeof item === 'string') : [];
      for (const session of sessions) listed.add(session);
      const at = typeof workspace.updatedAt === 'string' ? Date.parse(workspace.updatedAt) : NaN;
      sightings.push({ tool: 'dsh', path: workspace.path, sessions: sessions.length, at: Number.isFinite(at) ? at : null });
    }
  }
  if (existsSync(cacheFile)) {
    const tables = (readJson(cacheFile) as { tables?: { sessions?: Record<string, unknown> } }).tables;
    for (const [sessionId, value] of Object.entries(tables?.sessions ?? {})) {
      const identity = (value as { identity?: { cwd?: unknown; createdAt?: unknown } }).identity;
      if (listed.has(sessionId) || typeof identity?.cwd !== 'string') continue;
      sightings.push({ tool: 'dsh', path: identity.cwd, sessions: 1,
        at: typeof identity.createdAt === 'number' ? identity.createdAt : null });
    }
  }
  return sightings;
}

/** Strips credentials, query strings and fragments so remotes can be displayed and stored. */
export function displayRemote(remote: string): string {
  try {
    const url = new URL(remote);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return remote;
  }
}

export async function gitInfo(path: string): Promise<GitInfo | undefined> {
  const git = async (...args: string[]) => {
    const result = await run('git', ['-C', path, ...args], {
      timeout: 5_000, maxBuffer: 64 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    });
    return result.stdout.trim();
  };
  try {
    const [top, common] = (await git('rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir')).split('\n');
    // A linked worktree shares the main checkout's common directory, so both map to one project.
    const main = basename(common) === '.git' ? dirname(common) : top;
    const root = existsSync(main) ? main : top;
    const remote = await git('-C', root, 'remote', 'get-url', 'origin').catch(() => '');
    const branch = await git('-C', root, 'branch', '--show-current').catch(() => '');
    return { root, remote: remote ? displayRemote(remote) : null, branch: branch || null };
  } catch {
    return undefined;
  }
}

const systemTemporaryRoots = ['/tmp', '/private/tmp', '/private/var/folders', '/var/folders'];

function excluded(path: string, home: string, temporaryRoots: string[]) {
  const inside = (parent: string) => path === parent || path.startsWith(parent + sep);
  return path === home || path === sep || temporaryRoots.some(inside)
    || [join(home, '.codex'), join(home, '.claude'), join(home, '.dsh'), join(home, 'Documents', 'Codex'),
      join(home, 'Downloads'), join(home, 'Desktop')].some(inside);
}

async function mapLimited<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  }));
  return results;
}

/**
 * Reads the local session records of Codex, Claude Code and DSH and groups them into candidate workspaces.
 * It only reads metadata (paths, counts and timestamps); session contents are never returned.
 */
export async function discoverWorkspaces(options: DiscoveryOptions): Promise<Discovery> {
  const home = resolve(options.home);
  const temporary = (options.temporaryRoots ?? systemTemporaryRoots).map(path => resolve(path));
  const unavailable: Discovery['unavailable'] = [];
  const sightings: Sighting[] = [];
  const readers: [DiscoveryTool, () => Sighting[]][] = [
    ['codex', () => codexSightings(home)],
    ['claude', () => claudeSightings(home)],
    ['dsh', () => dshSightings(options.dshHome ?? join(home, '.dsh'))],
  ];
  for (const [tool, read] of readers) {
    try { sightings.push(...read()); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      unavailable.push({ tool, reason: code === 'ENOENT' || (error as Error).message === 'state_not_found' ? 'not_installed' : 'unreadable' });
    }
  }
  const paths = [...new Set(sightings.map(sighting => sighting.path)
    .filter(path => isAbsolute(path)).map(path => resolve(path))
    .filter(path => !excluded(path, home, temporary) && existsSync(path) && statSync(path).isDirectory()))];
  const git = options.git ?? gitInfo;
  const infos = new Map(await mapLimited(paths, 8, async path => [path, await git(path)] as const));
  const grouped = new Map<string, { git: GitInfo | undefined; sightings: Sighting[] }>();
  for (const sighting of sightings) {
    const path = isAbsolute(sighting.path) ? resolve(sighting.path) : '';
    if (!infos.has(path)) continue;
    const info = infos.get(path);
    const root = info?.root ?? path;
    if (excluded(root, home, temporary)) continue;
    const group = grouped.get(root) ?? { git: info, sightings: [] };
    group.git ??= info;
    group.sightings.push(sighting);
    grouped.set(root, group);
  }
  const workspaces = [...grouped].map(([workspace, group]): DiscoveredWorkspace => {
    const sources = (['codex', 'claude', 'dsh'] as const).flatMap(tool => {
      const own = group.sightings.filter(sighting => sighting.tool === tool);
      return own.length ? [{ tool, sessions: own.reduce((total, item) => total + item.sessions, 0),
        lastActiveAt: newest(own.map(item => item.at)) }] : [];
    });
    return {
      workspace, title: basename(workspace).slice(0, 160) || workspace.slice(0, 160), sources,
      lastActiveAt: newest(sources.map(source => source.lastActiveAt)),
      git: group.git ? { remote: group.git.remote, branch: group.git.branch } : null,
    };
  }).filter((item, _, all) => item.git !== null
    // A plain directory that holds other discovered workspaces is a container, not a project.
    || !all.some(other => other.workspace.startsWith(item.workspace + sep)))
    .sort((a, b) => (b.lastActiveAt ?? -1) - (a.lastActiveAt ?? -1) || a.workspace.localeCompare(b.workspace));
  return { workspaces: workspaces.slice(0, maxWorkspaces), unavailable };
}

function slug(title: string, workspace: string) {
  const base = title.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').replace(/-+$/, '').slice(0, 100);
  return base || 'project-' + createHash('sha256').update(workspace).digest('hex').slice(0, 8);
}

/** Marks already registered workspaces and assigns stable, collision-free IDs to the rest. */
export function discoveredProjects(workspaces: DiscoveredWorkspace[], registered: { id: string; workspace: string }[]): DiscoveredProject[] {
  const byWorkspace = new Map(registered.map(project => [resolve(project.workspace), project.id]));
  const taken = new Set(registered.map(project => project.id));
  return workspaces.map(item => {
    const registeredProjectId = byWorkspace.get(item.workspace) ?? null;
    if (registeredProjectId) return { ...item, suggestedProjectId: registeredProjectId, registeredProjectId };
    const base = slug(item.title, item.workspace);
    let suggestedProjectId = base;
    for (let suffix = 2; taken.has(suggestedProjectId); suffix++) suggestedProjectId = `${base}-${suffix}`;
    taken.add(suggestedProjectId);
    return { ...item, suggestedProjectId, registeredProjectId };
  });
}

/** One command ID per workspace and project ID, so repeated imports are idempotent. */
export function importCommandId(workspace: string, projectId: string) {
  return 'discover-' + createHash('sha256').update(`${workspace}\n${projectId}`).digest('hex').slice(0, 32);
}

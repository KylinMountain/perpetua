import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { constants as zlibConstants, zstdDecompressSync } from 'node:zlib';

const run = promisify(execFile);

export const discoveryTools = ['codex', 'claude', 'dsh'] as const;
export type DiscoveryTool = typeof discoveryTools[number];
export type DiscoverySource = { tool: DiscoveryTool; sessions: number; lastActiveAt: number | null };
/** `path` is the directory the session was started in; it may be a subdirectory or a linked worktree of the workspace. */
export type DiscoveredSession = { tool: DiscoveryTool; sessionId: string; title: string | null; lastActiveAt: number | null; path: string };
export type DiscoveredWorkspace = {
  workspace: string; title: string; lastActiveAt: number | null; sources: DiscoverySource[];
  /** All recorded sessions, newest first. */
  sessions: DiscoveredSession[];
  git: { remote: string | null; branch: string | null } | null;
};
export type SessionPin = { projectId: string; tool: DiscoveryTool; sessionId: string };
export type Continuation = (
  | { mode: 'resume'; reason: 'pinned' | 'recent' | 'secretary' | 'employee_task_session'; tool: DiscoveryTool; sessionId: string; lastActiveAt: number | null }
  | { mode: 'new'; reason: 'no_sessions' | 'stale' | 'session_outside_workspace' | 'employee_runtime_selected' | 'secretary_new'
    | 'secretary_session_missing' | 'employee_task_context'; lastActiveAt: number | null }
) & {
  /** A pin whose session is no longer recorded; the age rule applies instead. */
  missingPin?: { tool: DiscoveryTool; sessionId: string };
};
export type DiscoveredProject = DiscoveredWorkspace & {
  suggestedProjectId: string; registeredProjectId: string | null; continuation: Continuation;
};
export type Discovery = {
  workspaces: DiscoveredWorkspace[];
  unavailable: { tool: DiscoveryTool; reason: string }[];
  /** Roots that do not exist or are not directories. */
  missingRoots: string[];
  /** Sessions whose directory lies outside every configured root. */
  sessionsOutsideRoots: number;
};
export type GitInfo = { root: string; remote: string | null; branch: string | null };
export type DiscoveryOptions = {
  home: string;
  dshHome?: string;
  /** Project roots. Each child directory is a project; without roots, projects come from session directories. */
  roots?: string[];
  /** Registered project directories, which are always listed and claim their sessions first. */
  projects?: string[];
  /** Directories whose contents are never projects. Defaults to the system temporary directories. */
  temporaryRoots?: string[];
  /** Perpetua's own data directory. Sessions run there (secretary, employee homes) never suggest a new project;
   * registered projects inside it are still listed through `projects`. */
  dataDirectory?: string;
  git?: (path: string) => Promise<GitInfo | undefined>;
};

/** One session (sessionId set) or a bare directory reference (sessionId null). */
type Sighting = { tool: DiscoveryTool; path: string; sessionId: string | null; title: string | null; at: number | null };

const maxHeaderBytes = 64 * 1024;
const maxWorkspaces = 500;
const titledClaudeSessions = 20;

function newest(values: (number | null)[]) {
  const known = values.filter((value): value is number => value !== null && Number.isFinite(value));
  return known.length ? Math.max(...known) : null;
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function shortTitle(value: unknown) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, 120) : null;
}

function codexSightings(home: string): Sighting[] {
  const directory = join(home, '.codex');
  const databases = readdirSync(directory).map(name => /^state_(\d+)\.sqlite$/.exec(name))
    .filter(match => match !== null).sort((a, b) => Number(b[1]) - Number(a[1]));
  if (!databases.length) throw new Error('state_not_found');
  const db = new DatabaseSync(join(directory, databases[0][0]), { readOnly: true });
  try {
    db.exec('PRAGMA query_only=1');
    const columns = new Set(db.prepare('PRAGMA table_info(threads)').all().map(row => String(row.name)));
    // Guardian reviews and spawned agents are internal threads of another session, not sessions to continue.
    const ownThreads = [
      columns.has('source') ? `source NOT LIKE '{"subagent"%'` : '',
      columns.has('thread_source') ? `coalesce(thread_source, '') NOT IN ('subagent', 'guardian_review')` : '',
    ].filter(Boolean).map(condition => ' AND ' + condition).join('');
    const rows = db.prepare(`SELECT id, cwd, ${columns.has('title') ? 'title' : 'NULL'} AS title, updated_at FROM threads
      WHERE archived=0 AND cwd<>''${ownThreads}`).all();
    return rows.map(row => ({ tool: 'codex' as const, path: String(row.cwd), sessionId: String(row.id), title: shortTitle(row.title),
      // Codex stores thread timestamps in seconds.
      at: row.updated_at === null ? null : Number(row.updated_at) * 1000 }));
  } finally { db.close(); }
}

function sessionHeader(file: string) {
  const header: { cwd?: string; title?: string } = {};
  const handle = openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(maxHeaderBytes);
    const size = readSync(handle, buffer, 0, buffer.length, 0);
    for (const line of buffer.subarray(0, size).toString('utf8').split('\n')) {
      if (!line.includes('"cwd"') && !line.includes('"summary"')) continue;
      try {
        const record = JSON.parse(line) as { cwd?: unknown; type?: unknown; summary?: unknown };
        if (header.cwd === undefined && typeof record.cwd === 'string') header.cwd = record.cwd;
        if (header.title === undefined && record.type === 'summary') header.title = shortTitle(record.summary) ?? undefined;
      } catch { /* A truncated final line is expected. */ }
      if (header.cwd !== undefined && header.title !== undefined) break;
    }
  } finally { closeSync(handle); }
  return header;
}

/** Reads a JSON file, reporting a damaged or unreadable file instead of discarding the tool's other records. */
function readJsonFile(path: string, damaged: () => void): unknown {
  try { return readJson(path); } catch { damaged(); return undefined; }
}

function claudeSightings(home: string, damaged: () => void): Sighting[] {
  const sightings: Sighting[] = [];
  const projects = join(home, '.claude', 'projects');
  const config = join(home, '.claude.json');
  if (!existsSync(projects) && !existsSync(config)) throw new Error('state_not_found');
  if (existsSync(projects)) {
    for (const entry of readdirSync(projects, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const directory = join(projects, entry.name);
      try {
        const files = readdirSync(directory).filter(name => name.endsWith('.jsonl'))
          .map(name => ({ id: name.slice(0, -'.jsonl'.length), file: join(directory, name), at: statSync(join(directory, name)).mtimeMs }))
          .sort((a, b) => b.at - a.at);
        // Each directory holds one working directory's sessions; only the newest headers are read.
        const headers = files.slice(0, titledClaudeSessions).map(item => sessionHeader(item.file));
        const path = headers.find(header => header.cwd !== undefined)?.cwd;
        if (!path) continue;
        files.forEach((item, index) => sightings.push({ tool: 'claude', path, sessionId: item.id,
          title: headers[index]?.title ?? null, at: item.at }));
      } catch { damaged(); }
    }
  }
  if (existsSync(config)) {
    const known = (readJsonFile(config, damaged) as { projects?: Record<string, unknown> } | undefined)?.projects ?? {};
    for (const path of Object.keys(known)) sightings.push({ tool: 'claude', path, sessionId: null, title: null, at: null });
  }
  return sightings;
}

/** The newest modification time among a DSH session directory's files, which tracks its last activity. */
function dshSessionActivity(dshHome: string) {
  const activity = new Map<string, number>();
  const sessions = join(dshHome, 'sessions');
  for (const workspace of childDirectories(sessions)) {
    for (const session of childDirectories(workspace)) {
      try {
        const times = [statSync(session).mtimeMs, ...readdirSync(session).map(name => statSync(join(session, name)).mtimeMs)];
        activity.set(basename(session), Math.max(...times));
      } catch { /* A session removed during the scan has no activity. */ }
    }
  }
  return activity;
}

// DSH session files are zstd-compressed JSON lines whose first line is {type:"session", id, createdAt, cwd}.
// Decompressing the first 16 KiB is enough for that line, so large transcripts are never read in full.
const dshSessionFile = /^session(\.v\d+)?\.jsonl\.zstd$/;
// Sessions the Owner starts. Multi-agent profiles also keep internal threads here (court-*, probe-*, pv-*).
const dshOwnerSession = /^(session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function dshSessionHeader(directory: string): { cwd: string; at: number | null } | undefined {
  const files = readdirSync(directory).filter(name => dshSessionFile.test(name)).sort().reverse();
  for (const name of files) {
    let fd: number | undefined;
    try {
      fd = openSync(join(directory, name), 'r');
      const buffer = Buffer.alloc(16_384);
      const read = readSync(fd, buffer, 0, buffer.length, 0);
      const text = zstdDecompressSync(buffer.subarray(0, read), { finishFlush: zlibConstants.ZSTD_e_flush }).toString('utf8');
      const end = text.indexOf('\n');
      const header = JSON.parse(end < 0 ? text : text.slice(0, end)) as { type?: unknown; cwd?: unknown; createdAt?: unknown };
      if (header.type === 'session' && typeof header.cwd === 'string') {
        return { cwd: header.cwd, at: typeof header.createdAt === 'number' ? header.createdAt : null };
      }
    } catch { /* an unreadable or still-empty file says nothing */ } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}

function dshSightings(dshHome: string, damaged: () => void): Sighting[] {
  const sightings: Sighting[] = [];
  const storages = join(dshHome, 'storages');
  const workspaceFile = join(storages, 'workspace.json');
  const cacheFile = join(storages, 'session_projcache.json');
  if (!existsSync(workspaceFile) && !existsSync(cacheFile)) throw new Error('state_not_found');
  const activity = dshSessionActivity(dshHome);
  const cached = new Map<string, { cwd?: string; at: number | null }>();
  if (existsSync(cacheFile)) {
    const tables = (readJsonFile(cacheFile, damaged) as { tables?: { sessions?: Record<string, unknown> } } | undefined)?.tables;
    for (const [sessionId, value] of Object.entries(tables?.sessions ?? {})) {
      const identity = (value as { identity?: { cwd?: unknown; createdAt?: unknown } }).identity;
      cached.set(sessionId, { cwd: typeof identity?.cwd === 'string' ? identity.cwd : undefined,
        at: typeof identity?.createdAt === 'number' ? identity.createdAt : null });
    }
  }
  // A session's own files or creation time date it; the workspace's update time says nothing about one session.
  const sessionAt = (sessionId: string) => newest([activity.get(sessionId) ?? null, cached.get(sessionId)?.at ?? null]);
  const listed = new Set<string>();
  if (existsSync(workspaceFile)) {
    const tables = (readJsonFile(workspaceFile, damaged) as { tables?: { workspaces?: Record<string, unknown> } } | undefined)?.tables;
    for (const value of Object.values(tables?.workspaces ?? {})) {
      const workspace = value as { path?: unknown; sessionIds?: unknown; updatedAt?: unknown };
      if (typeof workspace.path !== 'string') continue;
      const updated = typeof workspace.updatedAt === 'string' ? Date.parse(workspace.updatedAt) : NaN;
      const sessions = Array.isArray(workspace.sessionIds) ? workspace.sessionIds.filter(item => typeof item === 'string') : [];
      sightings.push({ tool: 'dsh', path: workspace.path, sessionId: null, title: null, at: Number.isFinite(updated) ? updated : null });
      for (const sessionId of sessions) {
        listed.add(sessionId);
        sightings.push({ tool: 'dsh', path: workspace.path, sessionId, title: null, at: sessionAt(sessionId) });
      }
    }
  }
  for (const [sessionId, item] of cached) {
    if (!listed.has(sessionId) && item.cwd) {
      listed.add(sessionId);
      sightings.push({ tool: 'dsh', path: item.cwd, sessionId, title: null, at: sessionAt(sessionId) });
    }
  }
  // The desktop app's workspace table lists only the workspaces it currently shows. Sessions from older
  // versions, other profiles and the command line exist only as files, so read their working directory there.
  for (const workspace of childDirectories(join(dshHome, 'sessions'))) {
    for (const session of childDirectories(workspace)) {
      const sessionId = basename(session);
      if (listed.has(sessionId) || !dshOwnerSession.test(sessionId)) continue;
      const header = dshSessionHeader(session);
      if (header) sightings.push({ tool: 'dsh', path: header.cwd, sessionId, title: null, at: newest([activity.get(sessionId) ?? null, header.at]) });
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
  const git = async (cwd: string, ...args: string[]) => {
    const result = await run('git', ['-C', cwd, ...args], {
      timeout: 5_000, maxBuffer: 64 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    });
    return result.stdout.trim();
  };
  try {
    const [top, common] = (await git(path, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir')).split('\n');
    // A linked worktree shares the main checkout's common directory, so both map to one project.
    const main = basename(common) === '.git' ? dirname(common) : top;
    const root = existsSync(main) ? main : top;
    const remote = await git(root, 'remote', 'get-url', 'origin').catch(() => '');
    const branch = await git(root, 'branch', '--show-current').catch(() => '');
    return { root, remote: remote ? displayRemote(remote) : null, branch: branch || null };
  } catch {
    return undefined;
  }
}

const systemTemporaryRoots = ['/tmp', '/private/tmp', '/private/var/folders', '/var/folders'];
const inside = (path: string, parent: string) => path === parent || path.startsWith(parent.endsWith(sep) ? parent : parent + sep);

function excluded(path: string, home: string, temporaryRoots: string[], dataDirectory?: string) {
  return path === home || path === sep || temporaryRoots.some(parent => inside(path, parent))
    || (dataDirectory !== undefined && inside(path, dataDirectory))
    || [join(home, '.codex'), join(home, '.claude'), join(home, '.dsh'), join(home, 'Documents', 'Codex'),
      join(home, 'Downloads'), join(home, 'Desktop')].some(parent => inside(path, parent));
}

function isDirectory(path: string) {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

function childDirectories(path: string) {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
      .map(entry => join(path, entry.name));
  } catch { return []; }
}

/**
 * Each child of a root is a project. A plain directory that groups Git checkouts, such as an
 * organization folder, contributes those checkouts instead.
 */
export function rootProjects(roots: string[]) {
  const projects = new Set<string>();
  for (const root of roots) {
    for (const child of childDirectories(root)) {
      if (existsSync(join(child, '.git'))) { projects.add(child); continue; }
      const checkouts = childDirectories(child).filter(path => existsSync(join(path, '.git')));
      for (const path of checkouts.length ? checkouts : [child]) projects.add(path);
    }
  }
  return [...projects];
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
 * Reads the local session records of Codex, Claude Code and DSH and attaches them to project directories.
 * It reads paths, session IDs, timestamps and each session's stored title. Codex titles are the start of the
 * first prompt; other conversation text is never read or returned.
 */
export async function discoverWorkspaces(options: DiscoveryOptions): Promise<Discovery> {
  const home = resolve(options.home);
  const temporary = (options.temporaryRoots ?? systemTemporaryRoots).map(path => resolve(path));
  const roots = [...new Set((options.roots ?? []).map(path => resolve(path)))];
  const missingRoots = roots.filter(path => !isDirectory(path));
  const unavailable: Discovery['unavailable'] = [];
  const sightings: Sighting[] = [];
  const readers: [DiscoveryTool, (damaged: () => void) => Sighting[]][] = [
    ['codex', () => codexSightings(home)],
    ['claude', damaged => claudeSightings(home, damaged)],
    ['dsh', damaged => dshSightings(options.dshHome ?? join(home, '.dsh'), damaged)],
  ];
  for (const [tool, read] of readers) {
    let partial = false;
    try {
      sightings.push(...read(() => { partial = true; }));
      if (partial) unavailable.push({ tool, reason: 'partially_unreadable' });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      unavailable.push({ tool, reason: code === 'ENOENT' || (error as Error).message === 'state_not_found' ? 'not_installed' : 'unreadable' });
    }
  }
  const git = options.git ?? gitInfo;
  // Agent data directories are excluded only after Git mapping, so their worktrees still reach the main checkout.
  const isTemporary = (path: string) => temporary.some(parent => inside(path, parent));
  const sessionPaths = [...new Set(sightings.map(sighting => sighting.path).filter(path => isAbsolute(path)).map(path => resolve(path))
    .filter(path => !isTemporary(path) && isDirectory(path)))];
  const configured = roots.length > 0;
  const registered = [...new Set((options.projects ?? []).map(path => resolve(path)))];
  const projectPaths = [...new Set([...(configured ? rootProjects(roots.filter(isDirectory)) : []), ...registered])];
  const infos = new Map(await mapLimited([...new Set([...sessionPaths, ...projectPaths.filter(isDirectory)])], 8,
    async path => [path, await git(path)] as const));
  const groups = new Map<string, { git: GitInfo | undefined; sightings: Sighting[] }>();
  for (const path of projectPaths) groups.set(path, { git: infos.get(path), sightings: [] });
  // Longest project path first, so nested projects win over their parents.
  const byDepth = [...projectPaths].sort((a, b) => b.length - a.length);
  let sessionsOutsideRoots = 0;
  for (const sighting of sightings) {
    const path = isAbsolute(sighting.path) ? resolve(sighting.path) : '';
    if (!infos.has(path)) continue;
    const info = infos.get(path);
    const located = info?.root ?? path;
    // The physical directory decides first; a checkout elsewhere falls back to its main checkout.
    let project = byDepth.find(candidate => inside(path, candidate)) ?? byDepth.find(candidate => inside(located, candidate));
    if (!project && configured) {
      if (sighting.sessionId) sessionsOutsideRoots++;
      continue;
    }
    if (!project) {
      if (excluded(located, home, temporary, options.dataDirectory && resolve(options.dataDirectory))) continue;
      project = located;
    }
    const group = groups.get(project) ?? { git: info, sightings: [] };
    group.git ??= info;
    group.sightings.push(sighting);
    groups.set(project, group);
  }
  const workspaces = [...groups].map(([workspace, group]): DiscoveredWorkspace => {
    const sessions = group.sightings.filter((item): item is Sighting & { sessionId: string } => item.sessionId !== null);
    const sources = discoveryTools.flatMap(tool => {
      const own = group.sightings.filter(sighting => sighting.tool === tool);
      return own.length ? [{ tool, sessions: sessions.filter(item => item.tool === tool).length,
        lastActiveAt: newest(own.map(item => item.at)) }] : [];
    });
    return {
      workspace, title: basename(workspace).slice(0, 160) || workspace.slice(0, 160), sources,
      sessions: sessions.sort((a, b) => (b.at ?? -1) - (a.at ?? -1))
        .map(item => ({ tool: item.tool, sessionId: item.sessionId, title: item.title, lastActiveAt: item.at, path: item.path })),
      lastActiveAt: newest(sources.map(source => source.lastActiveAt)),
      git: group.git ? { remote: group.git.remote, branch: group.git.branch } : null,
    };
  }).filter((item, _, all) => configured || item.git !== null || registered.includes(item.workspace)
    // Without roots, a plain directory that holds other discovered workspaces is a container, not a project.
    || !all.some(other => inside(other.workspace, item.workspace) && other.workspace !== item.workspace))
    .sort((a, b) => (b.lastActiveAt ?? -1) - (a.lastActiveAt ?? -1) || a.workspace.localeCompare(b.workspace));
  return { workspaces: workspaces.slice(0, maxWorkspaces), unavailable, missingRoots, sessionsOutsideRoots };
}

/**
 * Decides where the next piece of work on a project runs: a pinned session, the latest session
 * while it is recent enough, or a new session.
 */
export function continuation(sessions: DiscoveredSession[], pin: SessionPin | undefined, maxAgeMs: number, now: number): Continuation {
  const pinned = pin && sessions.find(item => item.tool === pin.tool && item.sessionId === pin.sessionId);
  if (pinned) return { mode: 'resume', reason: 'pinned', tool: pinned.tool, sessionId: pinned.sessionId, lastActiveAt: pinned.lastActiveAt };
  if (pin) return { ...continuation(sessions, undefined, maxAgeMs, now), missingPin: { tool: pin.tool, sessionId: pin.sessionId } };
  const latest = sessions.find(item => item.lastActiveAt !== null);
  if (!latest) return { mode: 'new', reason: 'no_sessions', lastActiveAt: null };
  if (now - latest.lastActiveAt! > maxAgeMs) return { mode: 'new', reason: 'stale', lastActiveAt: latest.lastActiveAt };
  return { mode: 'resume', reason: 'recent', tool: latest.tool, sessionId: latest.sessionId, lastActiveAt: latest.lastActiveAt };
}

function slug(title: string, workspace: string) {
  const base = title.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').replace(/-+$/, '').slice(0, 100);
  return base || 'project-' + createHash('sha256').update(workspace).digest('hex').slice(0, 8);
}

/** Marks registered workspaces, assigns stable collision-free IDs to the rest and applies the continuation rule. */
export function discoveredProjects(workspaces: DiscoveredWorkspace[], registered: { id: string; workspace: string }[],
  policy: { pins: SessionPin[]; maxAgeMs: number; now: number } = { pins: [], maxAgeMs: Number.POSITIVE_INFINITY, now: 0 }): DiscoveredProject[] {
  const byWorkspace = new Map(registered.map(project => [resolve(project.workspace), project.id]));
  const taken = new Set(registered.map(project => project.id));
  // Suggestions are assigned in path order, so activity changes between a scan and an import do not move them.
  const suggestions = new Map<string, string>();
  for (const item of [...workspaces].sort((a, b) => a.workspace.localeCompare(b.workspace))) {
    if (byWorkspace.has(item.workspace)) continue;
    const base = slug(item.title, item.workspace);
    let suggestion = base;
    for (let suffix = 2; taken.has(suggestion); suffix++) suggestion = `${base}-${suffix}`;
    taken.add(suggestion);
    suggestions.set(item.workspace, suggestion);
  }
  return workspaces.map(item => {
    const registeredProjectId = byWorkspace.get(item.workspace) ?? null;
    const suggestedProjectId = registeredProjectId ?? suggestions.get(item.workspace)!;
    const pin = registeredProjectId ? policy.pins.find(item => item.projectId === registeredProjectId) : undefined;
    return { ...item, suggestedProjectId, registeredProjectId,
      continuation: continuation(item.sessions, pin, policy.maxAgeMs, policy.now) };
  });
}

/** One command ID per workspace and project ID, so repeated imports are idempotent. */
export function importCommandId(workspace: string, projectId: string) {
  return 'discover-' + createHash('sha256').update(`${workspace}\n${projectId}`).digest('hex').slice(0, 32);
}

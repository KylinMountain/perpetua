import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { dirname, join, posix, win32 } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { id } from './domain.js';

export const workspaceBackupDirectory = 'workspace-files';
const relativePath = z.string().min(1).max(4_096).refine(value =>
  !value.includes('\\') && !value.includes('\0')
  && !value.split('/').some(part => !part || part === '.' || part === '..'),
'Backup workspace paths must be relative');
const workspaceFileSchema = z.strictObject({
  path: relativePath,
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export const workspaceBackupSchema = z.strictObject({
  sourceDataDirectory: z.string().min(1).refine(path => !path.includes('\0')),
  locations: z.array(z.strictObject({ id, path: relativePath })),
  files: z.array(workspaceFileSchema),
});
type WorkspaceBackup = z.infer<typeof workspaceBackupSchema>;
type WorkspaceFile = z.infer<typeof workspaceFileSchema>;

type LocationRow = { id: string; owner_id: string; kind: string; purpose: string; path: string;
  employee_id: string | null; project_id: string | null; idea_id: string | null; node_id: string; parent_id: string | null };
type ArtifactRow = { id: string; relative_path: string; path: string; digest: string; size: number;
  owner_id: string; project_id: string | null; employee_id: string | null; workspace_id: string; node_id: string;
  idea_id: string | null; pruned: number };

function pathStyle(root: string) {
  return !posix.isAbsolute(root) && win32.isAbsolute(root) ? win32 : posix;
}

function storageRoot(row: LocationRow, source: string) {
  const paths = pathStyle(source);
  if (row.node_id !== 'local') throw new Error('Backup workspace is not local');
  if (row.kind === 'execution' && row.purpose === 'evidence' && row.employee_id === null && row.idea_id === null) {
    return 'workspace-evidence/' + id.parse(row.project_id);
  }
  if (row.kind !== 'employee' || row.project_id !== null || row.idea_id !== null) throw new Error('Invalid backup workspace scope');
  const employeeId = id.parse(row.employee_id);
  if (row.purpose === 'secretary' && row.path === paths.join(source, 'secretary')) return 'secretary';
  return 'employees/' + employeeId;
}

const fileIdentity = (row: ArtifactRow) => JSON.stringify([row.workspace_id, row.digest, row.size, row.path]);

/** Indexed materials in reserved locations only; never walk a checkout or copy a native history. */
export function recordedWorkspaceBackup(db: DatabaseSync, source: string): WorkspaceBackup {
  const paths = pathStyle(source);
  if (!paths.isAbsolute(source) || paths.normalize(source) !== source) throw new Error('Invalid backup workspace data directory');
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_artifacts'").get()) {
    return workspaceBackupSchema.parse({ sourceDataDirectory: source, locations: [], files: [] });
  }
  const roots = db.prepare(`SELECT id,owner_id,kind,purpose,path,employee_id,project_id,idea_id,node_id,parent_id FROM workspace_locations
    WHERE managed=1 ORDER BY id`).all() as LocationRow[];
  const byWorkspace = new Map<string, { row: LocationRow; path: string }>();
  const register = (row: LocationRow, path: string) => byWorkspace.set(row.id, { row, path: relativePath.parse(path) });
  for (const row of roots) {
    if (row.kind === 'employee' || (row.kind === 'execution' && row.purpose === 'evidence')) {
      const path = storageRoot(row, source);
      if (row.path !== paths.join(source, ...path.split('/'))) throw new Error('Recorded backup workspace is outside its reserved directory');
      register(row, path);
    } else if (row.kind === 'project' && row.node_id === 'local') {
      const path = 'projects/' + id.parse(row.project_id);
      // A project can move outside the reserved tree without changing the historical managed bit.
      if (row.path === paths.join(source, ...path.split('/'))) register(row, path);
    }
  }
  for (const row of roots) {
    if (row.kind !== 'idea' || row.node_id !== 'local') continue;
    const parent = byWorkspace.get(row.parent_id ?? '');
    if (!parent || parent.row.kind !== 'project' || parent.row.project_id !== row.project_id || parent.row.owner_id !== row.owner_id) continue;
    const path = parent.path + '/ideas/' + id.parse(row.idea_id);
    if (row.path !== paths.join(source, ...path.split('/'))) throw new Error('Recorded backup Idea is outside its reserved directory');
    register(row, path);
  }
  // Newer stores can prune records in place and share a physical evidence copy. The original owner of a
  // shared copy may itself be pruned, but it remains in the DB to authorize that physical path.
  const hasRetention = db.prepare('PRAGMA table_info(workspace_artifacts)').all().some(column => column.name === 'pruned_at');
  const rows = db.prepare(`SELECT a.id,a.relative_path,a.path,a.digest,a.size,a.owner_id,a.project_id,a.employee_id,
      a.workspace_id,a.node_id,a.idea_id,${hasRetention ? 'a.pruned_at IS NOT NULL' : '0'} AS pruned
    FROM workspace_artifacts a JOIN workspace_locations l ON a.workspace_id=l.id
    WHERE l.managed=1 ORDER BY a.id`).all().filter(row => byWorkspace.has(String(row.workspace_id))) as ArtifactRow[];
  const directCopies = new Set<string>();
  for (const row of rows) {
    const location = byWorkspace.get(row.workspace_id)!;
    const expected = paths.join(location.row.path, ...relativePath.parse(row.relative_path).split('/'));
    if (row.path === expected) directCopies.add(fileIdentity(row));
  }
  const files = new Map<string, WorkspaceFile>();
  for (const row of rows) {
    if (row.pruned) continue;
    const { row: workspace, path } = byWorkspace.get(row.workspace_id)!;
    if (row.node_id !== workspace.node_id || row.owner_id !== workspace.owner_id || row.project_id !== workspace.project_id
      || (workspace.purpose !== 'evidence' && row.idea_id !== workspace.idea_id)
      || (workspace.kind === 'employee' && row.employee_id !== workspace.employee_id)) {
      throw new Error('Invalid backup workspace artifact scope');
    }
    const expected = paths.join(workspace.path, ...row.relative_path.split('/'));
    if (row.path !== expected && (!hasRetention || workspace.kind !== 'execution' || workspace.purpose !== 'evidence' || !directCopies.has(fileIdentity(row)))) {
      throw new Error('Recorded backup workspace artifact is outside its registered path');
    }
    const file = workspaceFileSchema.parse({
      path: path + '/' + paths.relative(workspace.path, row.path).split(paths.sep).join('/'), bytes: row.size, sha256: row.digest,
    });
    const old = files.get(file.path);
    if (old && (old.bytes !== file.bytes || old.sha256 !== file.sha256)) throw new Error('Conflicting backup workspace artifact records');
    files.set(file.path, file);
  }
  return workspaceBackupSchema.parse({ sourceDataDirectory: source, locations: roots.filter(row => byWorkspace.has(row.id))
    .map(row => ({ id: row.id, path: byWorkspace.get(row.id)!.path })),
    files: [...files.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0) });
}

function filePath(root: string, path: string) {
  const parts = relativePath.parse(path).split('/');
  if (process.platform === 'win32' && parts.some(part => part.includes(':'))) throw new Error('Invalid Windows workspace file path');
  return join(root, ...parts);
}

async function checkParents(root: string, directory: string) {
  let parent = directory;
  for (;;) {
    if (!(await lstat(parent)).isDirectory() || await realpath(parent) !== parent) throw new Error('Unsafe workspace artifact directory');
    if (parent === root) return;
    const next = dirname(parent);
    if (parent === next) throw new Error('Workspace artifact path escapes its root');
    parent = next;
  }
}

/** Check actual bytes against the DB-bound manifest while copying to a private staging tree. */
async function copyWorkspaceFile(source: string, file: WorkspaceFile, destination?: string) {
  const path = filePath(source, file.path);
  await checkParents(source, dirname(path));
  const from = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await from.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size !== file.bytes) throw new Error('Invalid recorded workspace artifact');
    const target = destination && filePath(destination, file.path);
    if (target) await mkdir(dirname(target), { mode: 0o700, recursive: true });
    const to = target ? await open(target, 'wx', 0o600) : undefined;
    try {
      const hash = createHash('sha256');
      let offset = 0;
      for await (const chunk of from.createReadStream({ autoClose: false })) {
        const bytes = Buffer.from(chunk);
        hash.update(bytes);
        if (offset + bytes.length > file.bytes) throw new Error('Workspace artifact changed during backup');
        if (to) await to.writeFile(bytes);
        offset += bytes.length;
      }
      const after = await from.stat();
      const current = await lstat(path);
      await checkParents(source, dirname(path));
      if (before.ino !== current.ino || before.dev !== current.dev || !current.isFile() || current.nlink !== 1
        || before.size !== after.size || before.mtimeMs !== after.mtimeMs || offset !== file.bytes || hash.digest('hex') !== file.sha256) {
        throw new Error('Backup workspace artifact digest mismatch');
      }
    } finally { await to?.close(); }
  } finally { await from.close(); }
}

export async function copyWorkspaceBackup(workspace: WorkspaceBackup, source: string, destination?: string) {
  // Private roots with no indexed files are restored as empty, ready for profile regeneration.
  for (const location of workspace.locations) {
    if (destination) await mkdir(filePath(destination, location.path), { mode: 0o700, recursive: true });
    else await checkParents(source, filePath(source, location.path));
  }
  for (const file of workspace.files) await copyWorkspaceFile(source, file, destination);
}

export function rebaseWorkspaceBackup(db: DatabaseSync, workspace: WorkspaceBackup, destination: string) {
  const paths = pathStyle(workspace.sourceDataDirectory);
  const locate = db.prepare('UPDATE workspace_locations SET path=? WHERE id=?');
  const projectRoot = db.prepare(`UPDATE projects SET workspace=? WHERE workspace=? AND EXISTS(
    SELECT 1 FROM workspace_locations WHERE id=? AND kind='project' AND project_id=projects.id AND owner_id=projects.owner_id)`);
  const artifacts = db.prepare('SELECT id,path FROM workspace_artifacts WHERE workspace_id=?');
  const update = db.prepare('UPDATE workspace_artifacts SET path=? WHERE id=?');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const location of workspace.locations) {
      const from = paths.join(workspace.sourceDataDirectory, ...location.path.split('/'));
      const to = filePath(destination, location.path);
      for (const row of artifacts.all(location.id)) {
        // Pruned records need not have a file but should not keep a stale absolute path.
        const relative = paths.relative(from, String(row.path)).split(paths.sep).join('/');
        update.run(filePath(to, relative), String(row.id));
      }
      projectRoot.run(to, from, location.id);
      locate.run(to, location.id);
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

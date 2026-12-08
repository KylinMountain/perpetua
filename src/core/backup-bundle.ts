import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, open, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { id } from './domain.js';
import { freezeRestoredDatabase, latestRecoveryCheck, recoveryState } from './recovery-state.js';
import { captureManagedTargets, hasManagedServices, managedTargetDirectory, managedTargetFile,
  managedTargetSchema, restoredManagedTargets } from './backup-managed-targets.js';
import type { ManagedTarget } from './backup-managed-targets.js';
import { copyWorkspaceBackup, rebaseWorkspaceBackup, recordedWorkspaceBackup, workspaceBackupDirectory,
  workspaceBackupSchema } from './backup-workspace-artifacts.js';

const databaseName = 'employee.sqlite';
const artifactsName = 'employee-artifacts';
const manifestName = 'manifest.json';
const fingerprintSchema = z.strictObject({ bytes: z.number().int().nonnegative(), sha256: z.string().regex(/^[0-9a-f]{64}$/) });
const bundleFields = z.strictObject({
  schemaVersion: z.number().int().positive(),
  database: fingerprintSchema,
  artifacts: z.array(fingerprintSchema.extend({ ref: id })),
});
const targetsSchema = z.array(managedTargetSchema);
const manifestSchema = z.discriminatedUnion('version', [bundleFields.extend({ version: z.literal(1) }),
  bundleFields.extend({ version: z.literal(2), managedTargets: targetsSchema }),
  bundleFields.extend({ version: z.literal(3), managedTargets: targetsSchema, workspace: workspaceBackupSchema })]);
type Manifest = z.infer<typeof manifestSchema>;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export async function isBundleDatabase(path: string) {
  if (basename(path) !== databaseName) return false;
  return !!await readManifest(dirname(path)).catch(() => undefined);
}

async function readManifest(directory: string) {
  const file = await open(join(directory, manifestName), readFlags);
  try {
    if (!(await file.stat()).isFile()) throw new Error('Backup manifest must be a regular file');
    return manifestSchema.parse(JSON.parse(await file.readFile('utf8')));
  } finally {
    await file.close();
  }
}

async function fingerprint(path: string) {
  const file = await open(path, readFlags);
  try {
    if (!(await file.stat()).isFile()) throw new Error('Backup entries must be regular files');
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      hash.update(chunk);
      bytes += chunk.length;
    }
    return { bytes, sha256: hash.digest('hex') };
  } finally {
    await file.close();
  }
}

function readSchemaVersion(db: DatabaseSync) {
  if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
    throw new Error('Employee backup SQLite integrity check failed');
  }
  return Number(db.prepare('SELECT max(version) AS version FROM schema_migrations').get()?.version);
}

function artifactReferences(db: DatabaseSync) {
  return db.prepare(`SELECT artifact_ref AS ref, evidence_hash AS digest FROM evaluations WHERE artifact_ref IS NOT NULL
    UNION SELECT artifact_ref, NULL FROM dispatches WHERE artifact_ref IS NOT NULL
    UNION SELECT operation_id, NULL FROM dispatches WHERE state='running' AND dsh_session_id IS NOT NULL
    ${hasManagedServices(db) ? `UNION SELECT d.operation_id,NULL FROM dispatches d JOIN local_deployments x ON x.task_id=d.task_id
      JOIN tasks t ON t.id=d.task_id WHERE t.state IN ('running','verifying','unknown') AND d.launch_committed_at IS NOT NULL` : ''}
    ORDER BY ref`).all();
}

function verifyReferences(db: DatabaseSync, manifest: Manifest) {
  const found = new Map(manifest.artifacts.map(entry => [entry.ref, entry.sha256]));
  if (found.size !== manifest.artifacts.length) throw new Error('Duplicate artifact in backup manifest');
  const references = artifactReferences(db);
  for (const { ref, digest } of references) {
    if (digest !== null && found.get(String(ref)) !== digest) throw new Error('Backup is missing recorded evaluation evidence');
  }
  const allowed = new Set(references.map(row => row.ref));
  for (const ref of found.keys()) if (!allowed.has(ref)) throw new Error('Unreferenced artifact in backup manifest');
}

export async function verifyBackupBundle(directory: string): Promise<Manifest> {
  const artifacts = join(directory, artifactsName);
  if (!(await lstat(directory)).isDirectory() || !(await lstat(artifacts)).isDirectory()) {
    throw new Error('Expected a backup directory and an artifact directory');
  }
  const manifest = await readManifest(directory);
  const database = join(directory, databaseName);
  const check = async (path: string, expected: { bytes: number; sha256: string }) => {
    const actual = await fingerprint(path);
    if (actual.bytes !== expected.bytes || actual.sha256 !== expected.sha256) throw new Error('Backup entry digest mismatch');
  };
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const present = await lstat(database + suffix).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return false;
    });
    if (present) throw new Error('Backup database must be standalone');
  }
  await check(database, manifest.database);
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    if (readSchemaVersion(db) !== manifest.schemaVersion) throw new Error('Backup schema version mismatch');
    verifyReferences(db, manifest);
    if (manifest.version !== 1) {
      const observed = targetsSchema.parse(await captureManagedTargets(db, artifacts));
      if (JSON.stringify(observed) !== JSON.stringify(manifest.managedTargets)) throw new Error('Backup managed target inventory mismatch');
    }
    if (manifest.version === 3) {
      if (JSON.stringify(recordedWorkspaceBackup(db, manifest.workspace.sourceDataDirectory)) !== JSON.stringify(manifest.workspace)) {
        throw new Error('Backup workspace artifact inventory mismatch');
      }
    }
  } finally {
    db.close();
  }
  for (const artifact of manifest.artifacts) await check(join(artifacts, artifact.ref), artifact);
  if (manifest.version === 3) {
    const workspaceRoot = join(await realpath(directory), workspaceBackupDirectory);
    if (!(await lstat(workspaceRoot)).isDirectory()) throw new Error('Expected backup workspace artifact directory');
    await copyWorkspaceBackup(manifest.workspace, workspaceRoot);
  }
  return manifest;
}

async function copyArtifact(source: string, destination: string) {
  const file = await open(source, readFlags).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!file) return false;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 65_536) throw new Error('Invalid finalized Employee artifact');
    await writeFile(destination, await file.readFile(), { mode: 0o600, flag: 'wx' });
    return true;
  } finally { await file.close(); }
}

// The caller holds the exclusive daemon directory lock for the entire copy.
export async function createBackupBundle(source: string, destination: string): Promise<Manifest> {
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    await mkdir(destination, { mode: 0o700 });
    try {
      const database = join(destination, databaseName);
      await backup(db, database);
      const snapshot = new DatabaseSync(database);
      let schemaVersion: number;
      let references: ReturnType<typeof artifactReferences>;
      let managedTargets: ManagedTarget[];
      let workspace: ReturnType<typeof recordedWorkspaceBackup>;
      const sourceArtifacts = join(dirname(source), artifactsName);
      try {
        snapshot.exec('PRAGMA journal_mode=DELETE');
        schemaVersion = readSchemaVersion(snapshot);
        references = artifactReferences(snapshot);
        managedTargets = await captureManagedTargets(snapshot, sourceArtifacts);
        workspace = recordedWorkspaceBackup(snapshot, await realpath(dirname(source)));
      } finally {
        snapshot.close();
      }
      const targetArtifacts = join(destination, artifactsName);
      await mkdir(targetArtifacts, { mode: 0o700 });
      const artifacts: Manifest['artifacts'] = [];
      for (const ref of new Set(references.map(row => id.parse(row.ref)))) {
        const target = join(targetArtifacts, ref);
        if (await copyArtifact(join(sourceArtifacts, ref), target)) artifacts.push({ ref, ...await fingerprint(target) });
      }
      const targetFiles = managedTargets.filter(managedTargetFile);
      if (targetFiles.length) await mkdir(join(targetArtifacts, managedTargetDirectory), { mode: 0o700 });
      for (const target of targetFiles) {
        if (!await copyArtifact(join(sourceArtifacts, managedTargetDirectory, target.key),
          join(targetArtifacts, managedTargetDirectory, target.key))) throw new Error('Managed target disappeared during backup');
      }
      if (workspace.locations.length) {
        const workspaceRoot = join(destination, workspaceBackupDirectory);
        await mkdir(workspaceRoot, { mode: 0o700 });
        await copyWorkspaceBackup(workspace, workspace.sourceDataDirectory, workspaceRoot);
      }
      const extended = workspace.locations.length ? { version: 3, managedTargets, workspace }
        : managedTargets.length ? { version: 2, managedTargets } : { version: 1 };
      const manifest = manifestSchema.parse({ ...extended, schemaVersion, database: await fingerprint(database), artifacts });
      await writeFile(join(destination, manifestName), JSON.stringify(manifest) + '\n', { mode: 0o600, flag: 'wx' });
      return await verifyBackupBundle(destination);
    } catch (error) {
      await rm(destination, { force: true, recursive: true });
      throw error;
    }
  } finally {
    db.close();
  }
}

export async function stageBackupRestore(source: string, destination: string) {
  const manifest = await verifyBackupBundle(source);
  const stage = await mkdtemp(join(await realpath(dirname(destination)), '.employee-restore-'));
  let created = false, published = false;
  try {
    await mkdir(join(stage, artifactsName), { mode: 0o700 });
    const targets = manifest.version === 1 ? undefined : manifest.managedTargets;
    const targetFiles = (targets ?? []).filter(managedTargetFile);
    if (targetFiles.length) await mkdir(join(stage, artifactsName, managedTargetDirectory), { mode: 0o700 });
    for (const name of [databaseName, manifestName, ...manifest.artifacts.map(item => join(artifactsName, item.ref)),
      ...targetFiles.map(item => join(artifactsName, managedTargetDirectory, item.key))]) {
      await copyFile(join(source, name), join(stage, name), constants.COPYFILE_EXCL);
    }
    if (manifest.version === 3) {
      const workspaceRoot = join(stage, workspaceBackupDirectory);
      await mkdir(workspaceRoot, { mode: 0o700 });
      await copyWorkspaceBackup(manifest.workspace, join(await realpath(source), workspaceBackupDirectory), workspaceRoot);
    }
    const copied = await verifyBackupBundle(stage);
    if (JSON.stringify(copied) !== JSON.stringify(manifest)) throw new Error('Backup changed during restore');
    const file = join(stage, databaseName);
    const db = new DatabaseSync(file);
    let state;
    try {
      const restoreRoot = join(await realpath(dirname(destination)), basename(destination));
      if (manifest.version === 3) rebaseWorkspaceBackup(db, manifest.workspace, restoreRoot);
      state = freezeRestoredDatabase(db, manifest.database.sha256, targets);
    } finally {
      db.close();
    }
    await mkdir(destination, { mode: 0o700 });
    created = true;
    await rename(join(stage, artifactsName), join(destination, artifactsName));
    if (manifest.version === 3) for (const root of new Set(manifest.workspace.locations.map(location => location.path.split('/')[0]!))) {
      await rename(join(stage, workspaceBackupDirectory, root), join(destination, root));
    }
    // Publish the database only after its freeze marker is committed and artifacts are available.
    await link(file, join(destination, databaseName));
    published = true;
    return { ...state, mode: 'frozen', artifactCount: manifest.artifacts.length, ...(targets ? { managedTargetCount: targetFiles.length } : {}),
      ...(manifest.version === 3 ? { workspaceArtifactFileCount: manifest.workspace.files.length } : {}) };
  } finally {
    if (created && !published) await rm(destination, { force: true, recursive: true });
    await rm(stage, { force: true, recursive: true });
  }
}

export function inspectBackupRestore(directory: string, ownerId: string) {
  const db = new DatabaseSync(join(directory, databaseName), { readOnly: true });
  try {
    const state = recoveryState(db);
    if (!state) throw new Error('Employee database is not a staged restore');
    const projects = db.prepare(`SELECT p.id,p.title,p.state AS historicalState,
      (SELECT count(*) FROM dispatches d WHERE d.owner_id=p.owner_id AND d.project_id=p.id
        AND d.state IN ('queued','claimed','running','unknown')) AS unresolvedDispatches,
      (SELECT coalesce(sum(r.amount),0) FROM reservations r WHERE r.owner_id=p.owner_id AND r.project_id=p.id
        AND r.state IN ('held','pending_reconciliation')) AS reservedUnits
      FROM projects p WHERE p.owner_id=? ORDER BY p.id`).all(ownerId);
    const targets = restoredManagedTargets(db, ownerId);
    const review = latestRecoveryCheck(db, ownerId, String(state.incarnation));
    return { ...state, mode: 'frozen', projects, ...(targets.length ? { managedTargets: targets } : {}),
      ...(review ? { lastRecoveryCheck: review } : {}) };
  } finally {
    db.close();
  }
}

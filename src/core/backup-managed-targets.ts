import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { id } from './domain.js';
import type { ProjectScope } from './domain.js';
import { deploymentRequest, deploymentServiceKey, localDeployment, manifestDigest, matchesDeployment,
  readDeploymentManifest } from './local-deployments.js';

export const managedTargetDirectory = 'managed-local';
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const identity = { ownerId: id, projectId: id, serviceId: id, key: digest, verifiedDeploymentId: id.nullable() };
export const managedTargetSchema = z.discriminatedUnion('state', [
  z.strictObject({ ...identity, state: z.enum(['not_deployed', 'missing']) }),
  z.strictObject({ ...identity, state: z.enum(['verified', 'pending']), deploymentId: id, operationId: id,
    bytes: z.number().int().nonnegative().max(65_536), sha256: digest }),
]);
export type ManagedTarget = z.infer<typeof managedTargetSchema>;
type Service = ProjectScope & { serviceId: string; verifiedDeploymentId: string | null };
export type RestoredManagedTarget = ManagedTarget | (Service & { state: 'legacy_unpacked' });

export function hasManagedServices(db: DatabaseSync): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='managed_local_services'").get();
}

export function managedServices(db: DatabaseSync): Service[] {
  if (!hasManagedServices(db)) return [];
  return db.prepare(`SELECT owner_id AS ownerId,project_id AS projectId,id AS serviceId,current_deployment_id AS verifiedDeploymentId
    FROM managed_local_services ORDER BY owner_id,project_id,id`).all() as unknown as Service[];
}

export function restoredManagedTargets(db: DatabaseSync, ownerId: string): RestoredManagedTarget[] {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='employee_recovery_targets'").get()) {
    return db.prepare("SELECT target FROM employee_recovery_targets WHERE json_extract(target,'$.ownerId')=? ORDER BY rowid").all(ownerId)
      .map(row => managedTargetSchema.parse(JSON.parse(String(row.target))));
  }
  return managedServices(db).filter(service => service.ownerId === ownerId).map(service => ({ ...service, state: 'legacy_unpacked' }));
}

export function managedTargetFile(target: ManagedTarget): target is Extract<ManagedTarget, { bytes: number }> {
  return 'bytes' in target;
}

function fileMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') throw error;
}

export async function captureManagedTargets(db: DatabaseSync, artifacts: string): Promise<ManagedTarget[]> {
  const services = managedServices(db);
  if (services.length === 0) return [];
  const directory = join(artifacts, managedTargetDirectory);
  const directoryStat = await lstat(directory).catch(fileMissing);
  if (directoryStat && !directoryStat.isDirectory()) throw new Error('Managed target directory must be a real directory');
  const legacyManifest = !db.prepare("SELECT 1 FROM pragma_table_info('managed_local_services') WHERE name='health_probe_port'").get();
  const targets: ManagedTarget[] = [];
  for (const service of services) {
    const key = deploymentServiceKey(service, service.serviceId);
    const snapshot = await readDeploymentManifest(join(directory, key)).catch(fileMissing);
    if (!snapshot) {
      const hasLaunch = db.prepare(`SELECT 1 FROM local_deployments x JOIN dispatches d ON d.task_id=x.task_id
        WHERE x.owner_id=? AND x.project_id=? AND x.service_id=? AND d.launch_committed_at IS NOT NULL LIMIT 1`)
        .get(service.ownerId, service.projectId, service.serviceId);
      targets.push({ ...service, key, state: service.verifiedDeploymentId || hasLaunch ? 'missing' : 'not_deployed' });
      continue;
    }
    const { record, bytes } = snapshot;
    const deployment = localDeployment(db, service, 'id', id.parse(record?.deploymentId), legacyManifest);
    if (!deployment?.task_id || deployment.service_id !== service.serviceId
      || !matchesDeployment(record, deploymentRequest(deployment)) || typeof record.content !== 'string'
      || manifestDigest(record.content) !== deployment.release_digest) throw new Error('Managed target does not match a recorded deployment');
    const operation = db.prepare(`SELECT d.operation_id,t.state AS task_state,e.evidence_hash
      FROM local_deployments x JOIN dispatches d ON d.task_id=x.task_id JOIN tasks t ON t.id=x.task_id
      LEFT JOIN evaluations e ON e.id=x.evaluation_id AND e.verdict='accepted'
      WHERE x.owner_id=? AND x.project_id=? AND x.id=? AND d.launch_committed_at IS NOT NULL`)
      .get(service.ownerId, service.projectId, deployment.id);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const verified = deployment.id === service.verifiedDeploymentId;
    if (!operation || operation.operation_id !== record.operationId || (verified ? operation.evidence_hash !== sha256
      : !['running', 'verifying', 'unknown'].includes(String(operation.task_state))
        || deployment.previous_deployment_id !== service.verifiedDeploymentId)) {
      throw new Error('Managed target does not match verified or in-flight evidence');
    }
    const artifact = await readDeploymentManifest(join(artifacts, id.parse(record.operationId))).catch(fileMissing);
    if (!artifact?.bytes.equals(bytes)) throw new Error('Managed target lacks matching deployment artifact');
    targets.push({ ...service, key, state: verified ? 'verified' : 'pending', deploymentId: deployment.id,
      operationId: record.operationId, bytes: bytes.length, sha256 });
  }
  return targets;
}

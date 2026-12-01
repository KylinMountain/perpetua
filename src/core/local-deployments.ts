import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { id, localDeploymentRunbook } from './domain.js';
import type { Execution, ExecutionResult, LocalDeploymentRequest, ProjectScope, VerificationInput, VerificationResult } from './domain.js';

export const deploymentUnits = 1;
export const manifestDigest = (content: string) => createHash('sha256').update(content).digest('hex');

export type Deployment = {
  id: string; service_id: string; release_id: string; previous_deployment_id: string | null; rollback_of: string | null;
  goal_version: number; charter_revision: number; expires_at: number; digest: string; task_id: string | null;
  content: string; release_digest: string; current_deployment_id: string | null; goal_id: string;
};

export function localDeployment(db: DatabaseSync, scope: ProjectScope, field: 'id' | 'task_id', value: string) {
  return db.prepare(`SELECT d.*,r.content,r.digest AS release_digest,s.current_deployment_id,s.goal_id
    FROM local_deployments d JOIN local_releases r ON r.owner_id=d.owner_id AND r.project_id=d.project_id AND r.service_id=d.service_id AND r.id=d.release_id
    JOIN managed_local_services s ON s.owner_id=d.owner_id AND s.project_id=d.project_id AND s.id=d.service_id
    WHERE d.owner_id=? AND d.project_id=? AND d.${field}=?`).get(scope.ownerId, scope.projectId, value) as Deployment | undefined;
}

export function deploymentRequest(row: Deployment): LocalDeploymentRequest {
  return { deploymentId: row.id, serviceId: row.service_id, releaseId: row.release_id, releaseDigest: row.release_digest,
    previousDeploymentId: row.previous_deployment_id, runbook: localDeploymentRunbook };
}

export function matchesDeployment(actual: LocalDeploymentRequest | undefined, expected: LocalDeploymentRequest): boolean {
  return !!actual && actual.deploymentId === expected.deploymentId && actual.serviceId === expected.serviceId
    && actual.releaseId === expected.releaseId && actual.releaseDigest === expected.releaseDigest
    && actual.previousDeploymentId === expected.previousDeploymentId && actual.runbook === expected.runbook;
}

export function projectDeployments(db: DatabaseSync, scope: ProjectScope) {
  const services = db.prepare(`SELECT id,goal_id AS goalId,current_deployment_id AS currentDeploymentId FROM managed_local_services
    WHERE owner_id=? AND project_id=? ORDER BY id`).all(scope.ownerId, scope.projectId);
  const releases = db.prepare(`SELECT id,service_id AS serviceId,digest FROM local_releases WHERE owner_id=? AND project_id=?
    ORDER BY service_id,id`).all(scope.ownerId, scope.projectId);
  const deployments = db.prepare(`SELECT x.id,x.service_id AS serviceId,x.release_id AS releaseId,x.digest,x.expires_at AS expiresAt,
      x.previous_deployment_id AS previousDeploymentId,x.rollback_of AS rollbackOf,x.evaluation_id AS evaluationId,
      CASE t.state WHEN 'queued' THEN 'authorized' WHEN 'running' THEN 'deploying' WHEN 'verifying' THEN 'deploying'
        WHEN 'accepted' THEN 'verified' ELSE coalesce(t.state,'proposed') END AS state,q.pending AS recheckPending
    FROM local_deployments x LEFT JOIN tasks t ON t.id=x.task_id LEFT JOIN dispatches d ON d.task_id=t.id
    LEFT JOIN local_deployment_checks q ON q.dispatch_id=d.id
    WHERE x.owner_id=? AND x.project_id=? ORDER BY x.id`).all(scope.ownerId, scope.projectId);
  return { services, releases, deployments };
}

function targetPath(directory: string, scope: ProjectScope, serviceId: string) {
  return join(directory, 'managed-local', manifestDigest(JSON.stringify([scope.ownerId, scope.projectId, serviceId])));
}

type Manifest = LocalDeploymentRequest & { operationId: string; content: string };

async function readManifest(path: string): Promise<{ record: Manifest; bytes: Buffer }> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const size = (await file.stat());
    if (!size.isFile() || size.size > 65_536) throw new Error('Invalid local deployment manifest');
    const buffer = Buffer.alloc(65_537);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > 65_536) throw new Error('Invalid local deployment manifest size');
    const bytes = buffer.subarray(0, offset);
    return { bytes, record: JSON.parse(bytes.toString('utf8')) as Manifest };
  } finally { await file.close(); }
}

async function writeManifest(path: string, bytes: Buffer) {
  const file = await open(path, 'wx', 0o600);
  try { await file.writeFile(bytes); await file.sync(); }
  finally { await file.close(); }
}

export async function applyLocalDeployment(directory: string, execution: Execution): Promise<ExecutionResult> {
  const request = execution.deployment;
  if (!request || manifestDigest(execution.instruction) !== request.releaseDigest) return { state: 'unknown', localStopped: true };
  const ref = id.parse(execution.operationId);
  const target = targetPath(directory, execution, request.serviceId);
  const staged = `${target}.${ref}.pending`;
  try {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    if (await realpath(dirname(target)) !== join(await realpath(directory), 'managed-local')) {
      return { state: 'unknown', localStopped: true };
    }
    const current = await readManifest(target).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    });
    if ((current?.record.deploymentId ?? null) !== request.previousDeploymentId) return { state: 'unknown', localStopped: true };
    const bytes = Buffer.from(JSON.stringify({ ...request, operationId: ref, content: execution.instruction }));
    await writeManifest(join(directory, ref), bytes);
    await writeManifest(staged, bytes);
    await rename(staged, target);
    return { state: 'succeeded', artifactRef: ref, used: deploymentUnits };
  } catch {
    await unlink(staged).catch(() => {});
    return { state: 'unknown', localStopped: true };
  }
}

export async function verifyLocalDeployment(directory: string, input: VerificationInput): Promise<VerificationResult> {
  if (input.criteria.kind !== 'localDeployment') return { verdict: 'failed', reason: 'criteria_mismatch' };
  const expected = input.criteria.request;
  try {
    const path = targetPath(directory, input, expected.serviceId);
    if (await realpath(dirname(path)) !== join(await realpath(directory), 'managed-local')) return { verdict: 'failed', reason: 'invalid_artifact' };
    const [{ bytes, record }, applied] = await Promise.all([readManifest(join(directory, id.parse(input.artifactRef))),
      readManifest(path)]);
    if (!bytes.equals(applied.bytes) || !matchesDeployment(record, expected) || record.operationId !== input.artifactRef
      || typeof record.content !== 'string' || manifestDigest(record.content) !== expected.releaseDigest) {
      return { verdict: 'failed', reason: 'criteria_mismatch' };
    }
    return { verdict: 'accepted', evidenceHash: createHash('sha256').update(bytes).digest('hex'), deployment: expected };
  } catch (error) {
    return { verdict: 'failed', reason: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'artifact_missing' : 'invalid_artifact' };
  }
}

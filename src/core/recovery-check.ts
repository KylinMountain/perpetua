import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { managedTargetDirectory, restoredManagedTargets } from './backup-managed-targets.js';
import type { RestoredManagedTarget } from './backup-managed-targets.js';
import { deploymentRequest, localDeployment, verifyLocalDeployment } from './local-deployments.js';
import { recordRecoveryCheck, recoveryState } from './recovery-state.js';

async function observeTarget(db: DatabaseSync, artifacts: string, target: RestoredManagedTarget, port?: number) {
  const identity = { projectId: target.projectId, serviceId: target.serviceId, verifiedDeploymentId: target.verifiedDeploymentId,
    snapshotState: target.state };
  if (target.state === 'missing' || target.state === 'legacy_unpacked') {
    return { ...identity, status: 'blocked', reason: target.state === 'missing' ? 'snapshot_missing' : 'legacy_target_not_captured' };
  }
  if (target.state === 'not_deployed') {
    const dir = join(artifacts, managedTargetDirectory);
    try {
      if (!(await lstat(dir)).isDirectory()) return { ...identity, status: 'blocked', reason: 'target_directory_invalid' };
      await lstat(join(dir, target.key));
      return { ...identity, status: 'blocked', reason: 'unrecorded_target_present' };
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { ...identity, status: 'absent_as_expected' }
        : { ...identity, status: 'blocked', reason: 'target_unreadable' };
    }
  }
  if (!('operationId' in target)) throw new Error('Invalid managed target inventory');
  const legacy = !db.prepare("SELECT 1 FROM pragma_table_info('managed_local_services') WHERE name='health_probe_port'").get();
  const deployment = localDeployment(db, target, 'id', target.deploymentId, legacy);
  const operation = db.prepare(`SELECT d.id FROM dispatches d WHERE d.owner_id=? AND d.project_id=? AND d.task_id=? AND d.operation_id=?`)
    .get(target.ownerId, target.projectId, deployment?.task_id ?? null, target.operationId);
  if (!deployment?.task_id || !operation || deployment.service_id !== target.serviceId) {
    return { ...identity, status: 'blocked', reason: 'deployment_evidence_unavailable' };
  }
  const proof = await verifyLocalDeployment(artifacts, { ownerId: target.ownerId, projectId: target.projectId,
    taskId: deployment.task_id, dispatchId: String(operation.id), artifactRef: target.operationId,
    criteria: { kind: 'localDeployment', request: deploymentRequest(deployment) } }, port);
  if (proof.verdict === 'failed') return { ...identity, status: 'blocked', reason: proof.reason };
  if (proof.evidenceHash !== target.sha256) return { ...identity, status: 'blocked', reason: 'target_changed_since_snapshot' };
  return { ...identity, status: target.state === 'pending' ? 'pending_evidence_verified' : 'verified', deploymentId: deployment.id,
    operationId: target.operationId, evidenceDigest: proof.evidenceHash, healthEvidenceDigest: proof.deploymentHealthDigest ?? null };
}

// Called under the recovery directory lock. Record a review without publishing a controller or applying any operations.
export async function checkStagedRestore(directory: string, ownerId: string, port?: number) {
  const path = join(directory, 'employee.sqlite');
  if (!(await lstat(path)).isFile()) throw new Error('Staged restore database must be a regular file');
  const db = new DatabaseSync(path);
  try {
    const state = recoveryState(db);
    if (!state) throw new Error('Employee database is not a staged restore');
    const incarnation = String(state.incarnation);
    const managedTargets = [];
    for (const target of restoredManagedTargets(db, ownerId)) {
      managedTargets.push(await observeTarget(db, join(directory, 'employee-artifacts'), target, port));
    }
    const unresolvedDispatches = db.prepare(`SELECT d.project_id AS projectId,d.id AS dispatchId,d.operation_id AS operationId,
        d.state AS dispatchState,t.state AS taskState,r.state AS reservationState,r.amount AS reservedUnits,r.used AS usedUnits
      FROM dispatches d JOIN tasks t ON t.id=d.task_id LEFT JOIN reservations r ON r.dispatch_id=d.id
      WHERE d.owner_id=? AND (d.state IN ('queued','claimed','running','unknown') OR t.state IN ('unknown','verifying')
        OR r.state IN ('held','pending_reconciliation')) ORDER BY d.project_id,d.id`).all(ownerId);
    const unknownReceipts = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='finance_receipts'").get()
      ? db.prepare(`SELECT r.project_id AS projectId,r.source_id AS sourceId,r.receipt_id AS receiptId,r.currency,r.revision
        FROM finance_receipts r WHERE r.owner_id=? AND r.amount_minor IS NULL AND NOT EXISTS (SELECT 1 FROM finance_receipts next
          WHERE next.owner_id=r.owner_id AND next.source_id=r.source_id AND next.receipt_id=r.receipt_id AND next.revision>r.revision)
        ORDER BY r.project_id,r.source_id,r.receipt_id`).all(ownerId) : [];
    const report = { mode: 'frozen', incarnation, sourceDigest: state.sourceDigest, managedTargets, unresolvedDispatches, unknownReceipts,
      remainingGates: ['old_control_plane_isolation', 'external_actions_and_ledger_reconciliation'] };
    return { ...report, ...recordRecoveryCheck(db, ownerId, incarnation, report) };
  } finally { db.close(); }
}

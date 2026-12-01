import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Governance } from '../dist/core/governance.js';
import { FixtureAdapter, FixtureVerifier } from '../dist/core/runtime.js';
import { Storage } from '../dist/core/storage.js';

test('local deployment switches the managed manifest, reconciles after restart, and verifies rollback as a new action', async t => {
  const root = mkdtempSync(join(tmpdir(), 'perpetua-deployment-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'state.sqlite');
  const artifacts = join(root, 'artifacts');
  let storage = await Storage.open(path);
  t.after(() => storage.close());
  const clock = { now: () => 1_000 };
  const worker = new FixtureAdapter(artifacts, clock);
  const verifier = new FixtureVerifier(artifacts);
  let kernel = new Governance(storage, clock);
  let version;
  let serial = 0;
  const send = (type, payload, expected = 'allow') => {
    const result = kernel.command('owner', { type, payload, projectId: 'garden', version: 1, commandId: `deploy-${++serial}`,
      ...(version ? { expectedVersion: version } : {}) });
    assert.equal(result.verdict, expected, result.reason);
    version = result.entityVersion;
    return result;
  };
  const status = () => kernel.status('owner')[0];
  const current = () => status().services[0].currentDeploymentId;
  const approval = deploymentId => ({ deploymentId, digest: status().deployments.find(item => item.id === deploymentId).digest });
  const propose = (deploymentId, releaseId, rollbackOf) => send('ProposeLocalDeployment', {
    deploymentId, releaseId, serviceId: 'reports', expiresAt: 2_000, ...(rollbackOf ? { rollbackOf } : {}),
  });
  const approveAndClaim = deploymentId => {
    send('ApproveLocalDeployment', approval(deploymentId));
    const execution = kernel.claimExecution();
    assert.equal(execution.deployment.deploymentId, deploymentId);
    assert.equal(kernel.authorizeExecution(execution), true);
    return execution;
  };
  const finish = async execution => {
    assert.equal(kernel.submitExecution(execution, await worker.start(execution)), true);
    const evidence = kernel.nextVerification();
    assert.equal(kernel.submitVerification(evidence, await verifier.verify(evidence)), true);
  };
  send('CreateProject', { title: 'Garden', workspace: '/fixture' });
  send('ActivateCharter', { purpose: 'Maintain local report service', reportIntervalMs: 60_000 });
  send('SetGoal', { goalId: 'maintain', title: 'Maintain', baseline: 'None', target: 'Usable config', kind: 'maintenance',
    criteria: { kind: 'fixtureValue', expected: 'configuration' }, reviewIntervalMs: 2_000 });
  send('SetBudget', { units: 6 });
  send('RegisterLocalService', { serviceId: 'reports', goalId: 'maintain' });
  for (const releaseId of ['v1', 'v2', 'v3']) send('RegisterLocalRelease', { serviceId: 'reports', releaseId, content: `config-${releaseId}` });
  propose('first', 'v1');
  assert.equal(send('ApproveLocalDeployment', { deploymentId: 'first', digest: 'a'.repeat(64) }, 'deny').reason,
    'deployment_digest_mismatch');
  assert.equal(kernel.claimExecution(), undefined);
  assert.equal(current(), null);
  await finish(approveAndClaim('first'));
  assert.equal(current(), 'first');
  const targetDirectory = join(artifacts, 'managed-local');
  const target = join(targetDirectory, readdirSync(targetDirectory)[0]);
  assert.equal(JSON.parse(readFileSync(target)).content, 'config-v1');
  propose('second', 'v2');
  propose('competing', 'v3');
  const interrupted = approveAndClaim('second');
  assert.equal(send('ApproveLocalDeployment', approval('competing'), 'deny').reason, 'deployment_service_busy');
  assert.equal((await worker.start(interrupted)).state, 'succeeded');
  assert.equal(JSON.parse(readFileSync(target)).releaseId, 'v2');
  assert.equal(current(), 'first');
  storage.close();
  storage = await Storage.open(path);
  kernel = new Governance(storage, clock);
  kernel.recover();
  assert.equal(current(), 'first');
  assert.equal(status().deployments.find(item => item.id === 'second').state, 'unknown');
  assert.equal(send('ApproveLocalDeployment', approval('competing'), 'deny').reason, 'deployment_service_busy');
  const reconciliation = kernel.nextLocalDeploymentCheck();
  const proof = await verifier.verify(reconciliation);
  assert.equal(proof.verdict, 'accepted');
  storage.db.exec(`CREATE TEMP TRIGGER interrupt_deployment_commit BEFORE UPDATE OF current_deployment_id ON managed_local_services
    BEGIN SELECT RAISE(ABORT, 'injected deployment commit failure'); END`);
  assert.throws(() => kernel.submitLocalDeploymentCheck(reconciliation, proof), /injected deployment commit failure/);
  assert.equal(current(), 'first');
  assert.equal(status().deployments.find(item => item.id === 'second').state, 'unknown');
  storage.db.exec('DROP TRIGGER interrupt_deployment_commit');
  assert.equal(kernel.submitLocalDeploymentCheck(reconciliation, proof), true);
  assert.equal(kernel.submitLocalDeploymentCheck(reconciliation, proof), false);
  assert.equal(current(), 'second');
  assert.equal(send('ApproveLocalDeployment', approval('competing'), 'deny').reason, 'deployment_intent_stale');
  assert.equal(send('ProposeLocalDeployment', { deploymentId: 'forged-rollback', serviceId: 'reports', releaseId: 'v3',
    rollbackOf: 'second', expiresAt: 2_000 }, 'deny').reason, 'deployment_rollback_not_verified');
  propose('rollback', 'v1', 'second');
  assert.equal(kernel.claimExecution(), undefined);
  await finish(approveAndClaim('rollback'));
  assert.equal(current(), 'rollback');
  assert.equal(JSON.parse(readFileSync(target)).content, 'config-v1');
  assert.deepEqual(status().deployments.filter(item => item.state === 'verified').map(item => [item.id, item.rollbackOf]),
    [['first', null], ['rollback', 'second'], ['second', null]]);
  assert.equal(status().committedUnits, 3);
  assert.equal(status().outcomes.length, 0);
  assert.equal(kernel.events('owner', 0).filter(event => event.type === 'deployment.verified').at(-1).payload.runbook,
    'local-manifest.v1');
  propose('unsafe-target', 'v3');
  const unsafe = approveAndClaim('unsafe-target');
  const outside = join(root, 'protected.txt');
  writeFileSync(outside, 'unmanaged content');
  unlinkSync(target);
  symlinkSync(outside, target);
  const declined = await worker.start(unsafe);
  assert.deepEqual(declined, { state: 'unknown', localStopped: true });
  assert.equal(kernel.submitExecution(unsafe, declined), true);
  const unreadable = kernel.nextLocalDeploymentCheck();
  assert.equal(kernel.submitLocalDeploymentCheck(unreadable, await verifier.verify(unreadable)), true);
  assert.equal(current(), 'rollback');
  assert.equal(readFileSync(outside, 'utf8'), 'unmanaged content');
  assert.equal(send('RecheckLocalDeployment', { deploymentId: 'unsafe-target' }).verdict, 'allow');
  assert.ok(kernel.nextLocalDeploymentCheck());
});

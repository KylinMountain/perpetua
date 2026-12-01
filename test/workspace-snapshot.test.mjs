import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Governance } from '../dist/core/governance.js';
import { localFixtureNode } from '../dist/core/local-placement.js';
import { FixtureAdapter, FixtureVerifier } from '../dist/core/runtime.js';
import { Storage } from '../dist/core/storage.js';
import { configuredWorkspaceSnapshot, snapshotRepository, workspaceSnapshotNode } from '../dist/core/workspace-snapshot.js';

const git = '/Library/Developer/CommandLineTools/usr/bin/git';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

test('Owner authorizes exact files from real Git and only verified snapshot evidence is recorded', {
  skip: process.platform !== 'darwin' || !existsSync(git),
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'perpetua-workspace-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const allowed = join(root, 'allowed');
  const repository = join(allowed, 'repo');
  mkdirSync(repository, { recursive: true });
  const run = (...args) => execFileSync(git, args, { cwd: repository, encoding: 'utf8' }).trim();
  run('init', '-q');
  const approvedBytes = 'approved content\n';
  writeFileSync(join(repository, 'notes.md'), approvedBytes);
  symlinkSync('notes.md', join(repository, 'link'));
  run('add', '.');
  run('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'snapshot');
  const revision = run('rev-parse', 'HEAD');
  writeFileSync(join(repository, 'notes.md'), 'uncommitted content\n');

  const storage = await Storage.open(join(root, 'state.sqlite'));
  t.after(() => storage.close());
  let now = 1_000;
  const clock = { now: () => now };
  const config = configuredWorkspaceSnapshot('owner', allowed);
  const kernel = new Governance(storage, clock, workspaceSnapshotNode(localFixtureNode(), config), undefined, config);
  const artifacts = join(root, 'artifacts');
  const worker = new FixtureAdapter(artifacts, clock, config);
  const verifier = new FixtureVerifier(artifacts);
  assert.equal(snapshotRepository(config, 'other-owner', repository), undefined);
  assert.equal(snapshotRepository(config, 'owner', root), undefined);
  let version;
  let serial = 0;
  const send = (type, payload, expected = 'allow') => {
    const result = kernel.command('owner', { type, payload, projectId: 'garden', version: 1, commandId: `workspace-${++serial}`,
      ...(version ? { expectedVersion: version } : {}) });
    assert.equal(result.verdict, expected, result.reason);
    version = result.entityVersion;
    return result;
  };
  send('CreateProject', { title: 'Garden', workspace: repository });
  send('ActivateCharter', { purpose: 'Review the repository', reportIntervalMs: 60_000 });
  send('SetGoal', { goalId: 'review', title: 'Review', baseline: 'None', target: 'Reviewed', kind: 'maintenance',
    criteria: { kind: 'fixtureValue', expected: 'reviewed' }, reviewIntervalMs: 2_000 });
  send('SetBudget', { units: 5 });
  const notes = { path: 'notes.md', sha256: hash(approvedBytes) };
  const request = { goalId: 'review', revision, files: [notes], expiresAt: 2_000 };
  assert.equal(send('RequestWorkspaceSnapshot', { ...request, files: [notes, notes] }, 'deny').reason, 'workspace_paths_repeated');
  send('RequestWorkspaceSnapshot', { ...request, expiresAt: 1_001 });
  const stale = kernel.claimExecution();
  now = 1_001;
  assert.equal(kernel.authorizeExecution(stale), false);

  send('RequestWorkspaceSnapshot', { ...request, files: [{ path: 'link', sha256: hash('notes.md') }] });
  const link = kernel.claimExecution();
  assert.equal(kernel.authorizeExecution(link), true);
  const rejected = await worker.start(link);
  assert.equal(rejected.state, 'snapshot_rejected');
  assert.equal(kernel.submitExecution(link, rejected), true);
  assert.equal(existsSync(join(artifacts, link.operationId)), false);

  send('RequestWorkspaceSnapshot', request);
  const execution = kernel.claimExecution();
  assert.equal(kernel.authorizeExecution({ ...execution, workspaceSnapshot: { ...execution.workspaceSnapshot, files: [] } }), false);
  assert.equal(kernel.authorizeExecution(execution), true);
  const result = await worker.start(execution);
  assert.equal(result.state, 'succeeded');
  assert.equal(kernel.submitExecution(execution, result), true);
  const evidence = kernel.nextVerification();
  const artifactPath = join(artifacts, result.artifactRef);
  const original = readFileSync(artifactPath);
  const artifact = JSON.parse(original);
  assert.equal(Buffer.from(artifact.workspaceSnapshot.files[0].base64, 'base64').toString(), approvedBytes);
  assert.equal(readFileSync(join(repository, 'notes.md'), 'utf8'), 'uncommitted content\n');
  artifact.workspaceSnapshot.files[0].base64 = Buffer.from('changed evidence').toString('base64');
  writeFileSync(artifactPath, JSON.stringify(artifact));
  assert.equal((await verifier.verify(evidence)).verdict, 'failed');
  writeFileSync(artifactPath, original);
  const proof = await verifier.verify(evidence);
  assert.equal(proof.verdict, 'accepted');
  assert.equal(kernel.submitVerification(evidence, proof), true);
  assert.equal(kernel.status('owner')[0].outcomes.length, 0);
  assert.equal(kernel.events('owner', 0).filter(event => event.type === 'workspace.snapshot_verified').length, 1);
});

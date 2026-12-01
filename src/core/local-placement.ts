import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { timeAfter } from './domain.js';
import type { FixtureTaskKind, ProjectScope } from './domain.js';

export const localFixtureNodeId = 'local-fixture';
const fixtureKinds: readonly FixtureTaskKind[] = ['fixtureValue', 'fixturePublication', 'fixtureMeasurement', 'fixtureCommitment',
  'localDeployment', 'fixtureWorkRequest'];
const offerLifetimeMs = 30_000;

export type LocalNodeOffer = {
  nodeId: typeof localFixtureNodeId;
  capabilityVersion: string;
  observedAt: number;
  validUntil: number;
  slots: number;
  isolation: 'fixture-only' | 'fixture-and-dsh-loopback' | 'unverified';
  taskKinds: readonly FixtureTaskKind[];
  ownerId?: string;
  projects?: readonly ProjectScope[];
  requireProjectGrant?: boolean;
};

export type LocalNode = (now: number) => LocalNodeOffer;

export function localFixtureNode(slots = 2, projects?: readonly ProjectScope[], ownerId?: string, dshText = false,
  requireProjectGrant = false): LocalNode {
  const scope = projects?.map(project => ({ ...project }));
  const version = createHash('sha256').update(JSON.stringify({ driver: 'fixture-v2', slots, ownerId, scope, dshText,
    ...(requireProjectGrant ? { requireProjectGrant } : {}) })).digest('hex');
  return now => ({
    nodeId: localFixtureNodeId, capabilityVersion: version, observedAt: now, validUntil: timeAfter(now, offerLifetimeMs),
    slots, isolation: dshText ? 'fixture-and-dsh-loopback' : 'fixture-only',
    taskKinds: dshText ? [...fixtureKinds, 'dshText'] : fixtureKinds, ownerId, projects: scope, requireProjectGrant,
  });
}

export function isFreshLocalOffer(offer: LocalNodeOffer, now: number): boolean {
  return offer.nodeId === localFixtureNodeId && offer.observedAt <= now && now < offer.validUntil
    && offer.isolation !== 'unverified' && Number.isSafeInteger(offer.slots) && offer.slots > 0 && offer.slots <= 16;
}

export function allowsLocalProject(offer: LocalNodeOffer, scope: ProjectScope): boolean {
  return (!offer.ownerId || offer.ownerId === scope.ownerId) && (!offer.projects || offer.projects.some(project =>
    project.ownerId === scope.ownerId && project.projectId === scope.projectId));
}

export function acceptsLocalTask(offer: LocalNodeOffer, scope: ProjectScope, taskKind: FixtureTaskKind): boolean {
  return allowsLocalProject(offer, scope) && offer.taskKinds.includes(taskKind)
    && (taskKind !== 'dshText' || offer.isolation === 'fixture-and-dsh-loopback');
}

export function placedCapacity(db: DatabaseSync, nodeId: string, scope?: ProjectScope) {
  const row = db.prepare(`SELECT count(*) AS used,
    count(CASE WHEN state='release_pending' THEN 1 END) AS pending
    FROM local_placements WHERE node_id=? AND state IN ('held','release_pending')${scope ? ' AND owner_id=? AND project_id=?' : ''}`)
    .get(nodeId, ...(scope ? [scope.ownerId, scope.projectId] : []));
  return { used: Number(row?.used), releasePending: Number(row?.pending) };
}

type LocalGrant = { maxSlots: number; expiresAt: number; revokedAt: number | null; version: number };

export function localProjectGrant(db: DatabaseSync, scope: ProjectScope, offer: LocalNodeOffer, now: number) {
  const grant = db.prepare(`SELECT max_slots AS maxSlots,expires_at AS expiresAt,revoked_at AS revokedAt,version
    FROM local_node_grants WHERE owner_id=? AND project_id=?`).get(scope.ownerId, scope.projectId) as LocalGrant | undefined;
  const slots = grant ? (grant.revokedAt === null && grant.expiresAt > now ? grant.maxSlots : 0)
    : (offer.requireProjectGrant ? 0 : 1);
  return { slots, grant: grant ? { ...grant } : null };
}

export function holdLocalPlacement(db: DatabaseSync, scope: ProjectScope, dispatchId: string, offer: LocalNodeOffer, now: number,
  grantVersion: number | null) {
  const placed = db.prepare(`INSERT INTO local_placements
    (dispatch_id,owner_id,project_id,node_id,capability_version,state,updated_at,grant_version) VALUES (?,?,?,?,?,'held',?,?)
    ON CONFLICT(dispatch_id) DO UPDATE SET state='held',node_id=excluded.node_id,
      capability_version=excluded.capability_version,updated_at=excluded.updated_at,grant_version=excluded.grant_version
    WHERE local_placements.state='released'`).run(dispatchId, scope.ownerId, scope.projectId,
    offer.nodeId, offer.capabilityVersion, now, grantVersion);
  if (!placed.changes) throw new Error('Dispatch already holds a local placement');
}

export function localPlacement(db: DatabaseSync, scope: ProjectScope, dispatchId: string) {
  return db.prepare(`SELECT node_id AS nodeId,capability_version AS capabilityVersion,state,grant_version AS grantVersion
    FROM local_placements WHERE owner_id=? AND project_id=? AND dispatch_id=?`).get(scope.ownerId, scope.projectId, dispatchId);
}

export function setLocalPlacementState(db: DatabaseSync, scope: ProjectScope, dispatchId: string,
  state: 'released' | 'release_pending', now: number) {
  db.prepare(`UPDATE local_placements SET state=?,updated_at=? WHERE owner_id=? AND project_id=? AND dispatch_id=?
    AND state IN ('held','release_pending')`).run(state, now, scope.ownerId, scope.projectId, dispatchId);
}

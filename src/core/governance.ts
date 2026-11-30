import { createHash, randomUUID } from 'node:crypto';
import { id, ownerCommandSchema, systemClock } from './domain.js';
import type { Clock, Decision, Goal, OwnerCommand, Project } from './domain.js';
import type { Storage } from './storage.js';

type Scope = { ownerId: string; projectId: string };
type ProjectRow = {
  owner_id: string; id: string; title: string; workspace: string; steward_id: string;
  state: Project['state']; version: number; priority: number; purpose: string | null;
  report_interval_ms: number | null;
};
type GoalRow = {
  id: string; title: string; baseline: string; target: string; criteria: string;
  review_interval_ms: number; version: number;
};
type DecisionRow = {
  id: string; digest: string; verdict: Decision['verdict']; reason: string; entity_version: number | null;
};
type Outcome = Pick<Decision, 'verdict' | 'reason' | 'entityVersion'>;

export class CommandConflict extends Error {}

function fromRow(row: ProjectRow): Project {
  return {
    ownerId: row.owner_id, id: row.id, title: row.title, workspace: row.workspace, stewardId: row.steward_id,
    state: row.state, version: row.version, priority: row.priority, purpose: row.purpose,
    reportIntervalMs: row.report_interval_ms,
  };
}

export class Governance {
  constructor(private readonly storage: Storage, private readonly clock: Clock = systemClock) {}

  command(actorId: string, raw: unknown): Decision {
    const ownerId = id.parse(actorId);
    const command = ownerCommandSchema.parse(raw);
    const scope = { ownerId, projectId: command.projectId };
    // The strict, typed schema reconstructs objects in schema order before hashing.
    const digest = createHash('sha256').update(JSON.stringify(command)).digest('hex');
    const db = this.storage.db;
    return this.storage.transaction(() => {
      const previous = db.prepare('SELECT * FROM decisions WHERE actor_id=? AND command_id=?')
        .get(ownerId, command.commandId) as DecisionRow | undefined;
      if (previous) {
        if (previous.digest !== digest) throw new CommandConflict('command_id_payload_mismatch');
        return {
          decisionId: previous.id, verdict: previous.verdict, reason: previous.reason,
          entityVersion: previous.entity_version,
        };
      }
      const now = this.clock.now();
      const decisionId = randomUUID();
      const outcome = this.apply(scope, command, now);
      db.prepare(`INSERT INTO decisions
        (id, actor_id, command_id, project_id, type, digest, verdict, reason, entity_version, recorded_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        decisionId, ownerId, command.commandId, command.projectId, command.type, digest,
        outcome.verdict, outcome.reason, outcome.entityVersion, now,
      );
      if (outcome.verdict === 'allow') {
        this.recordEvent(scope, command.type, decisionId, { entityVersion: outcome.entityVersion }, now);
        this.wake(scope, now, command.type);
      }
      return { decisionId, ...outcome };
    });
  }

  status(ownerId: string) {
    const db = this.storage.db;
    const projects = db.prepare('SELECT * FROM projects WHERE owner_id=? ORDER BY id')
      .all(ownerId) as unknown as ProjectRow[];
    return projects.map(row => {
      const scope = { ownerId, projectId: row.id };
      const budget = db.prepare('SELECT limit_units FROM budget_accounts WHERE owner_id=? AND project_id=?')
        .get(ownerId, row.id);
      const wake = db.prepare('SELECT due_at, generation, reasons FROM wakeups WHERE owner_id=? AND project_id=?')
        .get(ownerId, row.id);
      return {
        ...fromRow(row), goals: this.goals(scope), budgetUnits: budget?.limit_units ?? null,
        wake: wake ? { dueAt: wake.due_at, generation: wake.generation, reasons: JSON.parse(String(wake.reasons)) } : null,
      };
    });
  }

  events(ownerId: string, after: number, limit = 100) {
    return this.storage.db.prepare(`SELECT sequence, event_id AS eventId, project_id AS projectId, type,
      occurred_at AS occurredAt, correlation_id AS correlationId, payload FROM outbox
      WHERE owner_id=? AND sequence>? ORDER BY sequence LIMIT ?`)
      .all(ownerId, after, limit).map(row => ({ ...row, schemaVersion: 1, payload: JSON.parse(String(row.payload)) }));
  }

  audit(ownerId: string, after: number, limit = 100) {
    return this.storage.db.prepare(`SELECT rowid AS sequence, id AS decisionId, command_id AS commandId,
      project_id AS projectId, type, digest, verdict, reason, entity_version AS entityVersion, recorded_at AS recordedAt
      FROM decisions WHERE actor_id=? AND rowid>? ORDER BY rowid LIMIT ?`).all(ownerId, after, limit);
  }

  private project({ ownerId, projectId }: Scope) {
    const row = this.storage.db.prepare('SELECT * FROM projects WHERE owner_id=? AND id=?')
      .get(ownerId, projectId) as ProjectRow | undefined;
    return row ? fromRow(row) : undefined;
  }

  private goals({ ownerId, projectId }: Scope): Goal[] {
    const rows = this.storage.db.prepare('SELECT * FROM goals WHERE owner_id=? AND project_id=? ORDER BY id')
      .all(ownerId, projectId) as unknown as GoalRow[];
    return rows.map(row => ({
      id: row.id, title: row.title, baseline: row.baseline, target: row.target, criteria: JSON.parse(row.criteria),
      reviewIntervalMs: row.review_interval_ms, version: row.version,
    }));
  }

  private apply(scope: Scope, command: OwnerCommand, now: number): Outcome {
    const { ownerId, projectId } = scope;
    const db = this.storage.db;
    const project = this.project(scope);
    const deny = (reason: string): Outcome => ({ verdict: 'deny', reason, entityVersion: project?.version ?? null });
    if (command.type === 'CreateProject') {
      if (project) return deny('project_already_exists');
      db.prepare(`INSERT INTO projects
        (owner_id, id, title, workspace, steward_id, state, version, priority, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'draft', 1, 0, ?, ?)`)
        .run(ownerId, projectId, command.payload.title, command.payload.workspace, randomUUID(), now, now);
      return { verdict: 'allow', reason: 'project_created', entityVersion: 1 };
    }
    if (!project) return deny('project_not_found');
    if (project.version !== command.expectedVersion) return deny('version_conflict');
    switch (command.type) {
      case 'ActivateCharter':
        if (project.state === 'paused') return deny('project_paused');
        db.prepare(`UPDATE projects SET state='active', purpose=?, report_interval_ms=? WHERE owner_id=? AND id=?`)
          .run(command.payload.purpose, command.payload.reportIntervalMs, ownerId, projectId);
        break;
      case 'SetGoal': {
        const goal = command.payload;
        db.prepare(`INSERT INTO goals VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
          ON CONFLICT(owner_id, project_id, id) DO UPDATE SET title=excluded.title, baseline=excluded.baseline,
            target=excluded.target, criteria=excluded.criteria, review_interval_ms=excluded.review_interval_ms,
            version=goals.version+1, updated_at=excluded.updated_at`)
          .run(ownerId, projectId, goal.goalId, goal.title, goal.baseline, goal.target, JSON.stringify(goal.criteria),
            goal.reviewIntervalMs, now, now);
        break;
      }
      case 'SetBudget':
        db.prepare(`INSERT INTO budget_accounts VALUES (?, ?, ?)
          ON CONFLICT(owner_id, project_id) DO UPDATE SET limit_units=excluded.limit_units`)
          .run(ownerId, projectId, command.payload.units);
        break;
      case 'UpdatePriority':
        db.prepare('UPDATE projects SET priority=? WHERE owner_id=? AND id=?')
          .run(command.payload.priority, ownerId, projectId);
        break;
      case 'GrantMandate': {
        const mandate = command.payload;
        if (mandate.expiresAt <= now) return deny('mandate_expired');
        if (!db.prepare('SELECT 1 FROM goals WHERE owner_id=? AND project_id=? AND id=?').get(ownerId, projectId, mandate.goalId)) {
          return deny('goal_not_found');
        }
        db.prepare(`INSERT INTO mandates VALUES (?, ?, ?, ?, ?, ?, NULL, 1)
          ON CONFLICT(owner_id, project_id, goal_id) DO UPDATE SET action=excluded.action, max_units=excluded.max_units,
            expires_at=excluded.expires_at, revoked_at=NULL, version=mandates.version+1`)
          .run(ownerId, projectId, mandate.goalId, mandate.action, mandate.maxUnits, mandate.expiresAt);
        break;
      }
      case 'RevokeMandate':
        if (!db.prepare(`UPDATE mandates SET revoked_at=?, version=version+1
          WHERE owner_id=? AND project_id=? AND goal_id=? AND revoked_at IS NULL`)
          .run(now, ownerId, projectId, command.payload.goalId).changes) return deny('active_mandate_not_found');
        break;
      case 'PauseProject':
        if (project.state !== 'active') return deny('project_not_active');
        db.prepare(`UPDATE projects SET state='paused' WHERE owner_id=? AND id=?`).run(ownerId, projectId);
        break;
      case 'ResumeProject':
        if (project.state !== 'paused') return deny('project_not_paused');
        db.prepare(`UPDATE projects SET state='active' WHERE owner_id=? AND id=?`).run(ownerId, projectId);
        break;
    }
    db.prepare('UPDATE projects SET version=version+1, updated_at=? WHERE owner_id=? AND id=?')
      .run(now, ownerId, projectId);
    return { verdict: 'allow', reason: 'applied', entityVersion: project.version + 1 };
  }

  private recordEvent({ ownerId, projectId }: Scope, type: string, correlationId: string, payload: unknown, now: number) {
    this.storage.db.prepare(`INSERT INTO outbox
      (event_id, owner_id, project_id, type, occurred_at, correlation_id, payload) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), ownerId, projectId, type, now, correlationId, JSON.stringify(payload));
  }

  private wake({ ownerId, projectId }: Scope, dueAt: number, reason: string) {
    const db = this.storage.db;
    const current = db.prepare('SELECT reasons FROM wakeups WHERE owner_id=? AND project_id=?').get(ownerId, projectId);
    const reasons = current ? JSON.parse(String(current.reasons)) as string[] : [];
    if (!reasons.includes(reason)) reasons.push(reason);
    db.prepare(`INSERT INTO wakeups VALUES (?, ?, 1, ?, ?)
      ON CONFLICT(owner_id, project_id) DO UPDATE SET generation=wakeups.generation+1,
        due_at=min(wakeups.due_at, excluded.due_at), reasons=excluded.reasons`)
      .run(ownerId, projectId, dueAt, JSON.stringify(reasons));
  }
}

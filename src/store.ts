import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import type { AdapterName, Dispatch, Project, Result, Task, TaskSpec } from './model.js';
import { adapterName, integer, required, taskSpec } from './model.js';

type Goal = {id: string; projectId: string; title: string; criteria: string};
type PlanningWake = {id: number; goalId: string; trigger: string; eventSequence: number | null};

export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string, private readonly now = Date.now) {
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
    this.transaction(() => {
      const { user_version } = this.get<{user_version: number}>('PRAGMA user_version')!;
      if (user_version === 7) return;
      if (user_version < 0 || user_version > 7) throw new Error('Unsupported Perpetual database version');
      if (user_version === 0) this.db.exec(`
        CREATE TABLE projects (
          id TEXT PRIMARY KEY, workspace TEXT NOT NULL, limitUnits INTEGER NOT NULL,
          policyVersion INTEGER NOT NULL DEFAULT 1, paused INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), goal TEXT NOT NULL,
          prompt TEXT NOT NULL, evidencePath TEXT NOT NULL, expectedSha256 TEXT NOT NULL,
          adapter TEXT NOT NULL, reserveUnits INTEGER NOT NULL, timeoutMs INTEGER NOT NULL,
          dueAt INTEGER NOT NULL, status TEXT NOT NULL, policyVersion INTEGER, approvedUntil INTEGER
        ) STRICT;
        CREATE INDEX due_tasks ON tasks(status, dueAt, id);
        CREATE TABLE task_retries (
          previousTask TEXT PRIMARY KEY REFERENCES tasks(id), nextTask TEXT NOT NULL REFERENCES tasks(id)
        ) STRICT;
        CREATE TABLE task_dependencies (
          taskId TEXT NOT NULL REFERENCES tasks(id), prerequisiteId TEXT NOT NULL REFERENCES tasks(id),
          PRIMARY KEY(taskId, prerequisiteId), CHECK(taskId<>prerequisiteId)
        ) STRICT;
        CREATE TABLE dispatches (
          id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES tasks(id),
          projectId TEXT NOT NULL REFERENCES projects(id), adapter TEXT NOT NULL, owner TEXT NOT NULL,
          workspace TEXT NOT NULL, reserveUnits INTEGER NOT NULL, timeoutMs INTEGER NOT NULL,
          leaseUntil INTEGER NOT NULL, status TEXT NOT NULL, usedUnits INTEGER,
          cancelRequested INTEGER NOT NULL DEFAULT 0, sessionRef TEXT
        ) STRICT;
        CREATE UNIQUE INDEX active_task ON dispatches(taskId) WHERE status IN ('running','unknown');
        CREATE UNIQUE INDEX active_workspace ON dispatches(workspace) WHERE status IN ('running','unknown');
        CREATE INDEX project_dispatches ON dispatches(projectId);
        CREATE TABLE events (
          sequence INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, entity TEXT NOT NULL,
          detail TEXT NOT NULL
        ) STRICT;
        CREATE TABLE inbox (
          source TEXT NOT NULL, eventId TEXT NOT NULL, digest TEXT NOT NULL,
          taskId TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(source, eventId)
        ) STRICT;
        CREATE TABLE settings (
          id INTEGER PRIMARY KEY CHECK(id = 1), limitUnits INTEGER,
          reportInterval INTEGER NOT NULL DEFAULT 0, nextReportAt INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        INSERT INTO settings(id,limitUnits) VALUES (1,NULL);
      `);
      if (user_version < 2) this.db.exec(`
        CREATE TABLE plan_members (
          source TEXT NOT NULL, eventId TEXT NOT NULL, taskId TEXT NOT NULL REFERENCES tasks(id),
          position INTEGER NOT NULL,
          FOREIGN KEY (source,eventId) REFERENCES inbox(source,eventId),
          PRIMARY KEY(source,eventId,taskId)
        ) STRICT;
        WITH RECURSIVE lineage(source,eventId,taskId,position) AS (
          SELECT i.source,i.eventId,e.entity,e.sequence
          FROM events e JOIN inbox i
            ON i.source=json_extract(e.detail,'$.source') AND i.eventId=json_extract(e.detail,'$.eventId')
          WHERE e.kind='task.proposed' AND json_type(e.detail,'$.after')='array'
          UNION ALL
          SELECT l.source,l.eventId,r.nextTask,l.position
          FROM lineage l JOIN task_retries r ON r.previousTask=l.taskId
        )
        INSERT INTO plan_members
        SELECT source,eventId,taskId,position FROM lineage l
        WHERE NOT EXISTS (SELECT 1 FROM task_retries r WHERE r.previousTask=l.taskId);
        CREATE TABLE planner_inputs (
          source TEXT NOT NULL, eventId TEXT NOT NULL, digest TEXT NOT NULL,
          FOREIGN KEY (source,eventId) REFERENCES inbox(source,eventId), PRIMARY KEY(source,eventId)
        ) STRICT;
      `);
      if (user_version < 3) this.db.exec(`
        CREATE TABLE confirmed_usage (
          dispatchId TEXT PRIMARY KEY REFERENCES dispatches(id),
          provider TEXT NOT NULL, receiptId TEXT NOT NULL, usedUnits INTEGER NOT NULL CHECK(usedUnits>=0),
          UNIQUE(provider,receiptId)
        ) STRICT;
      `);
      if (user_version < 4) this.db.exec(`
        CREATE TABLE goals (
          id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id),
          title TEXT NOT NULL, criteria TEXT NOT NULL
        ) STRICT;
        CREATE TABLE planning_wakes (
          id INTEGER PRIMARY KEY, goalId TEXT NOT NULL REFERENCES goals(id), trigger TEXT NOT NULL,
          eventSequence INTEGER REFERENCES events(sequence), claimToken TEXT, leaseUntil INTEGER,
          completedAt INTEGER, UNIQUE(goalId, trigger)
        ) STRICT;
        CREATE INDEX planning_wakes_pending ON planning_wakes(goalId, leaseUntil) WHERE completedAt IS NULL;
        CREATE TABLE goal_plans (
          source TEXT NOT NULL, eventId TEXT NOT NULL, goalId TEXT NOT NULL REFERENCES goals(id),
          wakeId INTEGER NOT NULL UNIQUE REFERENCES planning_wakes(id),
          FOREIGN KEY (source,eventId) REFERENCES inbox(source,eventId), PRIMARY KEY(source,eventId)
        ) STRICT;
      `);
      if (user_version < 5) this.db.exec(`
        ALTER TABLE goals ADD COLUMN closedAt INTEGER;
      `);
      if (user_version < 6) this.db.exec(`
        CREATE TABLE report_outbox (
          sequence INTEGER PRIMARY KEY REFERENCES events(sequence), deliveryKey TEXT NOT NULL UNIQUE,
          attempts INTEGER NOT NULL DEFAULT 0, nextAttemptAt INTEGER NOT NULL,
          claimToken TEXT, leaseUntil INTEGER, deliveredAt INTEGER
        ) STRICT;
        CREATE INDEX report_outbox_pending ON report_outbox(nextAttemptAt)
          WHERE deliveredAt IS NULL AND attempts<5;
      `);
      this.db.exec(`
        CREATE TABLE goal_mandates (
          goalId TEXT PRIMARY KEY REFERENCES goals(id), grantId TEXT NOT NULL UNIQUE, adapter TEXT NOT NULL,
          limitUnits INTEGER NOT NULL, expiresAt INTEGER NOT NULL, policyVersion INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE mandate_tasks (
          taskId TEXT PRIMARY KEY REFERENCES tasks(id), grantId TEXT NOT NULL,
          reservedUnits INTEGER NOT NULL, override INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE INDEX mandate_task_grant ON mandate_tasks(grantId);
        PRAGMA user_version = 7;
      `);
    });
  }

  close(): void { this.db.close(); }

  private get<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }

  private run(sql: string, ...args: SQLInputValue[]): void {
    this.db.prepare(sql).run(...args);
  }

  private transaction<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = action();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private event(kind: string, entity: string, detail: unknown): number {
    return this.get<{sequence: number}>(
      'INSERT INTO events(at,kind,entity,detail) VALUES (?,?,?,?) RETURNING sequence',
      this.now(), kind, entity, JSON.stringify(detail))!.sequence;
  }

  startGoal(id: string, projectId: string, title: string, criteria: string): number {
    const goal = {
      id: required(id, 'goal ID', 128),
      projectId: required(projectId, 'project ID', 128),
      title: required(title, 'goal title', 1024),
      criteria: required(criteria, 'goal criteria', 8000),
    };
    return this.transaction(() => {
      const existing = this.get<Goal>('SELECT * FROM goals WHERE id=?', goal.id);
      if (existing && (existing.projectId !== goal.projectId ||
        existing.title !== goal.title || existing.criteria !== goal.criteria)) {
        throw new Error('Goal ID already exists with different details');
      }
      if (!existing) {
        this.run('INSERT INTO goals(id,projectId,title,criteria) VALUES (?,?,?,?)',
          goal.id, goal.projectId, goal.title, goal.criteria);
        this.event('goal.started', goal.id, { projectId: goal.projectId });
      }
      this.enqueuePlanningWake(goal.id, 'start', null);
      return this.get<{id: number}>('SELECT id FROM planning_wakes WHERE goalId=? AND trigger=?', goal.id, 'start')!.id;
    });
  }

  private enqueuePlanningWake(goalId: string, trigger: string, eventSequence: number | null): void {
    this.run(`INSERT INTO planning_wakes(goalId,trigger,eventSequence) VALUES (?,?,?)
      ON CONFLICT(goalId,trigger) DO NOTHING`, goalId, trigger, eventSequence);
  }

  closeGoal(id: string, reason: string): void {
    required(id, 'goal ID', 128);
    required(reason, 'closure reason', 4096);
    this.transaction(() => {
      const goal = this.get<{closedAt: number | null}>('SELECT closedAt FROM goals WHERE id=?', id);
      if (!goal) throw new Error('Unknown goal');
      if (goal.closedAt !== null) return;
      this.run('UPDATE goals SET closedAt=? WHERE id=?', this.now(), id);
      this.run('UPDATE planning_wakes SET claimToken=NULL, leaseUntil=NULL WHERE goalId=? AND completedAt IS NULL', id);
      const goalTasks = `SELECT pm.taskId FROM plan_members pm
        JOIN goal_plans gp ON gp.source=pm.source AND gp.eventId=pm.eventId WHERE gp.goalId=?`;
      this.run(`UPDATE dispatches SET cancelRequested=1 WHERE status='running' AND taskId IN (${goalTasks})`, id);
      this.run(`UPDATE tasks SET status='cancelled' WHERE status IN ('proposed','queued','blocked')
        AND id IN (${goalTasks})`, id);
      this.event('goal.closed', id, {reason});
    });
  }

  claimPlanningWake(leaseMs: number, availableRounds?: Readonly<Record<string, number>>) {
    integer(leaseMs, 'planning lease', 1_000, 300_000);
    const roundsJson = availableRounds ? JSON.stringify(availableRounds) : null;
    return this.transaction(() => {
      const now = this.now();
      const wake = this.get<PlanningWake & Omit<Goal, 'id'> & {round: number; previousOutcome: string | null}>(`
        SELECT w.id, w.goalId, w.trigger, w.eventSequence, g.projectId, g.title, g.criteria,
          (SELECT count(*) FROM goal_plans gp WHERE gp.goalId=g.id) AS round,
          e.detail AS previousOutcome
        FROM planning_wakes w JOIN goals g ON g.id=w.goalId JOIN projects p ON p.id=g.projectId
        LEFT JOIN events e ON e.sequence=w.eventSequence AND e.kind='plan.completed'
        WHERE w.completedAt IS NULL AND (w.leaseUntil IS NULL OR w.leaseUntil<=?) AND p.paused=0 AND g.closedAt IS NULL
          AND NOT EXISTS (SELECT 1 FROM planning_wakes active WHERE active.goalId=w.goalId
            AND active.completedAt IS NULL AND active.leaseUntil>?)
          AND (? IS NULL OR (
            EXISTS (SELECT 1 FROM json_each(?) catalog WHERE catalog.key=g.id AND catalog.value>round)
            AND (SELECT count(*) FROM events failure
              WHERE failure.kind='planning.wake.failed' AND failure.entity=CAST(w.id AS TEXT))<3
          ))
        ORDER BY w.id LIMIT 1`, now, now, roundsJson, roundsJson);
      if (!wake) return undefined;
      const claimToken = randomUUID();
      const leaseUntil = now + leaseMs;
      this.run('UPDATE planning_wakes SET claimToken=?,leaseUntil=? WHERE id=?', claimToken, leaseUntil, wake.id);
      return {...wake, claimToken, leaseUntil};
    });
  }

  recordPlanningFailure(id: number, claimToken: string): void {
    this.transaction(() => {
      const wake = this.get<{goalId: string}>(`UPDATE planning_wakes SET claimToken=NULL
        WHERE id=? AND claimToken=? AND completedAt IS NULL AND leaseUntil>?
        RETURNING goalId`,
      id, claimToken, this.now());
      if (wake) this.event('planning.wake.failed', String(id), {goalId: wake.goalId});
    });
  }

  grantGoalMandate(goalId: string, adapter: string, limitUnits: number, expiresAt: number): void {
    required(goalId, 'goal ID', 128);
    const executor = adapterName(adapter);
    integer(limitUnits, 'mandate reservation limit', 0, 1_000_000_000);
    integer(expiresAt, 'mandate expiry', this.now() + 1);
    this.transaction(() => {
      const goal = this.get<{projectId: string; closedAt: number | null}>(
        'SELECT projectId,closedAt FROM goals WHERE id=?', goalId);
      if (!goal || goal.closedAt !== null) throw new Error('Mandate requires an open goal');
      const project = this.project(goal.projectId);
      if (project.paused) throw new Error('Cannot grant a mandate for a paused project');
      const grantId = randomUUID();
      this.run(`INSERT INTO goal_mandates VALUES (?,?,?,?,?,?)
        ON CONFLICT(goalId) DO UPDATE SET grantId=excluded.grantId, adapter=excluded.adapter,
        limitUnits=excluded.limitUnits, expiresAt=excluded.expiresAt, policyVersion=excluded.policyVersion`,
      goalId, grantId, executor, limitUnits, expiresAt, project.policyVersion);
      this.event('goal.mandate.granted', goalId, {grantId, adapter:executor, limitUnits, expiresAt});
    });
  }

  revokeGoalMandate(goalId: string): void {
    required(goalId, 'goal ID', 128);
    this.transaction(() => {
      const grant = this.get<{grantId: string}>('DELETE FROM goal_mandates WHERE goalId=? RETURNING grantId', goalId);
      if (grant) this.event('goal.mandate.revoked', goalId, grant);
    });
  }

  private autoAuthorizePlan(goalId: string, tasks: Task[]): void {
    const grant = this.get<{grantId: string; adapter: string; limitUnits: number; expiresAt: number}>(`
      SELECT grantId,adapter,limitUnits,expiresAt FROM goal_mandates WHERE goalId=? AND expiresAt>?
        AND policyVersion=(SELECT policyVersion FROM projects WHERE id=?)`, goalId, this.now(), tasks[0].projectId);
    if (!grant || tasks.some(task => task.adapter !== grant.adapter || task.dueAt >= grant.expiresAt)) return;
    const {units} = this.get<{units: number}>(`
      SELECT coalesce(sum(reservedUnits),0) AS units FROM mandate_tasks WHERE grantId=?`, grant.grantId)!;
    if (units + tasks.reduce((sum, task) => sum + task.reserveUnits, 0) > grant.limitUnits) return;
    for (const task of tasks) {
      this.authorizeLocked(task, grant.expiresAt);
      this.run('INSERT INTO mandate_tasks(taskId,grantId,reservedUnits) VALUES (?,?,?)',
        task.id, grant.grantId, task.reserveUnits);
    }
    this.event('goal.mandate.applied', goalId, {grantId:grant.grantId, taskIds:tasks.map(task=>task.id)});
  }

  private mandateAllows(taskId: string): boolean {
    return !this.get(`SELECT 1 FROM mandate_tasks mt WHERE mt.taskId=? AND mt.override=0
      AND NOT EXISTS (SELECT 1 FROM goal_mandates gm WHERE gm.grantId=mt.grantId AND gm.expiresAt>?)`,
    taskId, this.now());
  }

  submitPlanningWake(id: number, claimToken: string, input: unknown, automatic = false): string[] {
    integer(id, 'planning wake ID', 1);
    required(claimToken, 'planning claim token', 128);
    return this.transaction(() => {
      const wake = this.get<{goalId: string; projectId: string; title: string; completedAt: number | null}>(`
        SELECT w.goalId,g.projectId,g.title,w.completedAt FROM planning_wakes w
        JOIN goals g ON g.id=w.goalId JOIN projects p ON p.id=g.projectId
        WHERE w.id=? AND w.claimToken=?
          AND (w.completedAt IS NOT NULL OR (w.leaseUntil>? AND p.paused=0 AND g.closedAt IS NULL))`, id, claimToken, this.now());
      if (!wake) throw new Error('Planning claim is expired, replaced, or paused');
      const source = 'goal-planner';
      const eventId = String(id);
      if (wake.completedAt === null && this.get('SELECT eventId FROM inbox WHERE source=? AND eventId=?', source, eventId)) {
        throw new Error('Planning wake conflicts with an existing plan');
      }
      const taskIds = this.savePlan(source, eventId, input);
      if (wake.completedAt === null) {
        const tasks = this.plan(source, eventId);
        if (tasks.some(task => task.projectId !== wake.projectId || task.goal !== wake.title)) {
          throw new Error('Plan must belong to the claimed goal and project');
        }
        this.run('INSERT INTO goal_plans VALUES (?,?,?,?)', source, eventId, wake.goalId, id);
        this.run('UPDATE planning_wakes SET completedAt=? WHERE id=?', this.now(), id);
        this.event('goal.plan.proposed', wake.goalId, { wakeId: id, source, eventId });
        if (automatic) this.autoAuthorizePlan(wake.goalId, tasks);
      }
      return taskIds;
    });
  }

  project(id: string): Project {
    const project = this.get<Project>('SELECT * FROM projects WHERE id=?', id);
    if (!project) throw new Error('Unknown project');
    return project;
  }

  task(id: string): Task {
    const task = this.get<Task>('SELECT * FROM tasks WHERE id=?', id);
    if (!task) throw new Error('Unknown task');
    return task;
  }

  addProject(id: string, directory: string, limitUnits: number): void {
    required(id, 'project ID', 128);
    integer(limitUnits, 'limitUnits', 0, 1_000_000_000);
    const workspace = realpathSync(directory);
    if (!statSync(workspace).isDirectory()) throw new Error('Expected a workspace directory');
    this.transaction(() => {
      this.run('INSERT INTO projects(id,workspace,limitUnits) VALUES (?,?,?)', id, workspace, limitUnits);
      this.event('project.created', id, { workspace, limitUnits });
    });
  }

  setProjectPause(id: string, paused: boolean): void {
    this.transaction(() => {
      if (Boolean(this.project(id).paused) === paused) return;
      this.run('UPDATE projects SET paused=?, policyVersion=policyVersion+1 WHERE id=?', Number(paused), id);
      if (paused) this.run(`UPDATE planning_wakes SET claimToken=NULL, leaseUntil=NULL
        WHERE completedAt IS NULL AND claimToken IS NOT NULL
          AND goalId IN (SELECT id FROM goals WHERE projectId=?)`, id);
      this.event('project.policy', id, { paused });
    });
  }

  setPortfolioBudget(limit: number): void {
    integer(limit, 'limitUnits', 0, 1_000_000_000);
    this.transaction(() => {
      this.run('UPDATE settings SET limitUnits=? WHERE id=1', limit);
      this.event('portfolio.budget', 'portfolio', { limit });
    });
  }

  taskForEvent(source: string, eventId: string): {taskId: string; status: string} | undefined {
    return this.get(`SELECT t.id AS taskId,t.status FROM inbox i JOIN tasks t ON t.id=i.taskId
      WHERE i.source=? AND i.eventId=?`, source, eventId);
  }

  submit(source: string, eventId: string, input: unknown): string {
    required(source, 'source', 128);
    required(eventId, 'event ID', 128);
    const spec = taskSpec(input);
    const digest = createHash('sha256').update(JSON.stringify(spec)).digest('hex');
    return this.transaction(() => {
      const existing = this.get<{digest: string; taskId: string}>(
        'SELECT digest,taskId FROM inbox WHERE source=? AND eventId=?', source, eventId);
      if (existing) {
        if (existing.digest !== digest) throw new Error('Conflicting duplicate event');
        return existing.taskId;
      }
      this.insertTask(spec);
      this.run('INSERT INTO inbox VALUES (?,?,?,?)', source, eventId, digest, spec.id);
      this.event('task.proposed', spec.id, { source, eventId, digest });
      return spec.id;
    });
  }

  submitPlan(source: string, eventId: string, input: unknown, inputDigest?: string): string[] {
    return this.transaction(() => this.savePlan(source, eventId, input, inputDigest));
  }

  private savePlan(source: string, eventId: string, input: unknown, inputDigest?: string): string[] {
    required(source, 'source', 128);
    required(eventId, 'event ID', 128);
    if (!Array.isArray(input) || input.length === 0 || input.length > 100) throw new Error('Expected 1–100 plan tasks');
    const entries = input.map(raw => {
      const spec = taskSpec(raw);
      const dependencies: unknown = raw.after ?? [];
      if (!Array.isArray(dependencies)) throw new Error('Task after must be an array');
      return {spec, after: [...new Set(dependencies.map(id => required(id, 'prerequisite ID', 128)))]};
    });
    const known = new Set<string>();
    for (const {spec, after} of entries) {
      if (known.has(spec.id) || after.some(id => !known.has(id))) {
        throw new Error('Plan requires unique IDs and dependencies listed before their dependents');
      }
      if (spec.projectId !== entries[0].spec.projectId || spec.goal !== entries[0].spec.goal) {
        throw new Error('Plan tasks must share a project and goal');
      }
      known.add(spec.id);
    }
    const digest = createHash('sha256').update(JSON.stringify(entries)).digest('hex');
    const existing = this.get<{digest: string}>('SELECT digest FROM inbox WHERE source=? AND eventId=?', source, eventId);
    if (existing) {
      if (inputDigest !== undefined) return this.previousProposal(source, eventId, inputDigest)!.map(task => task.id);
      if (existing.digest !== digest) throw new Error('Conflicting duplicate event');
      return [...known];
    }
    for (const {spec, after} of entries) {
      this.insertTask(spec);
      for (const id of after) this.run('INSERT INTO task_dependencies VALUES (?,?)', spec.id, id);
      this.event('task.proposed', spec.id, { source, eventId, after });
    }
    this.run('INSERT INTO inbox VALUES (?,?,?,?)', source, eventId, digest, entries[0].spec.id);
    for (const [position, {spec}] of entries.entries()) {
      this.run('INSERT INTO plan_members VALUES (?,?,?,?)', source, eventId, spec.id, position);
    }
    if (inputDigest !== undefined) this.run('INSERT INTO planner_inputs VALUES (?,?,?)', source, eventId, inputDigest);
    return [...known];
  }

  plan(source: string, eventId: string): Array<Task & {after: string[]}> {
    const rows = this.db.prepare(`SELECT t.*, (SELECT json_group_array(prerequisiteId ORDER BY prerequisiteId)
      FROM task_dependencies WHERE taskId=t.id) AS dependencies
      FROM plan_members p JOIN tasks t ON t.id=p.taskId
      WHERE p.source=? AND p.eventId=? ORDER BY p.position`).all(source, eventId) as unknown as
        Array<Task & {dependencies: string}>;
    return rows.map(({dependencies, ...task}) => ({...task, after: JSON.parse(dependencies)}));
  }

  previousProposal(source: string, eventId: string, inputDigest: string) {
    if (!this.get('SELECT eventId FROM inbox WHERE source=? AND eventId=?', source, eventId)) return undefined;
    const input = this.get<{digest: string}>('SELECT digest FROM planner_inputs WHERE source=? AND eventId=?', source, eventId);
    if (input?.digest !== inputDigest) throw new Error('Conflicting duplicate event');
    return this.plan(source, eventId);
  }

  authorizePlan(source: string, eventId: string, until: number): string[] {
    integer(until, 'approval expiry', this.now() + 1);
    return this.transaction(() => {
      const tasks = this.plan(source, eventId).filter(task => task.status !== 'completed');
      if (!tasks.length) throw new Error('No plan tasks remain to authorize');
      for (const task of tasks) this.authorizeLocked(task, until);
      return tasks.map(task => task.id);
    });
  }

  scheduleReports(intervalMs: number): void {
    integer(intervalMs, 'report interval', 0, 2_147_483_647);
    if (intervalMs > 0 && intervalMs < 1000) throw new Error('Minimum report interval is one second');
    this.transaction(() => {
      this.run('UPDATE settings SET reportInterval=?,nextReportAt=? WHERE id=1', intervalMs, this.now() + intervalMs);
      this.event('report.schedule', 'portfolio', { intervalMs });
    });
  }

  reportIfDue(): void {
    const readSchedule = () => this.get<{reportInterval: number; nextReportAt: number}>(
      'SELECT reportInterval,nextReportAt FROM settings WHERE id=1')!;
    const due = ({reportInterval, nextReportAt}: ReturnType<typeof readSchedule>) =>
      reportInterval > 0 && nextReportAt <= this.now();
    if (!due(readSchedule())) return;
    this.transaction(() => {
      const schedule = readSchedule();
      if (!due(schedule)) return;
      this.run('UPDATE settings SET nextReportAt=? WHERE id=1', this.now() + schedule.reportInterval);
      const tasks = this.db.prepare('SELECT projectId,status,count(*) AS count FROM tasks GROUP BY projectId,status').all();
      const sequence = this.event('report.generated', 'portfolio', {
        scheduledAt: schedule.nextReportAt, tasks, committedUnits: this.exposure(),
      });
      this.run('INSERT INTO report_outbox(sequence,deliveryKey,nextAttemptAt) VALUES (?,?,?)',
        sequence, randomUUID(), this.now());
    });
  }

  claimReportDelivery() {
    return this.transaction(() => {
      const now = this.now();
      const report = this.get<{sequence: number; deliveryKey: string; detail: string}>(`
        SELECT o.sequence,o.deliveryKey,e.detail FROM report_outbox o JOIN events e ON e.sequence=o.sequence
        WHERE o.deliveredAt IS NULL AND o.attempts<5 AND o.nextAttemptAt<=?
          AND (o.leaseUntil IS NULL OR o.leaseUntil<=?)
        ORDER BY o.sequence LIMIT 1`, now, now);
      if (!report) return undefined;
      const claimToken = randomUUID();
      this.run('UPDATE report_outbox SET attempts=attempts+1,claimToken=?,leaseUntil=? WHERE sequence=?',
        claimToken, now + 30_000, report.sequence);
      return {...report, claimToken};
    });
  }

  settleReportDelivery(sequence: number, claimToken: string, delivered: boolean): boolean {
    return this.transaction(() => {
      const now = this.now();
      const current = this.get<{attempts: number}>(`SELECT attempts FROM report_outbox
        WHERE sequence=? AND claimToken=? AND deliveredAt IS NULL AND leaseUntil>?`, sequence, claimToken, now);
      if (!current) return false;
      this.run(`UPDATE report_outbox SET claimToken=NULL,leaseUntil=NULL,deliveredAt=?,nextAttemptAt=?
        WHERE sequence=?`, delivered ? now : null, now + 1000 * 2 ** current.attempts, sequence);
      this.event(delivered ? 'report.delivered' : 'report.delivery_failed', String(sequence), {
        attempts: current.attempts, exhausted: !delivered && current.attempts >= 5,
      });
      return true;
    });
  }

  private insertTask(spec: TaskSpec): void {
    this.run(`INSERT INTO tasks(id,projectId,goal,prompt,evidencePath,expectedSha256,adapter,reserveUnits,timeoutMs,dueAt,status)
      VALUES (?,?,?,?,?,?,?,?,?,?,'proposed')`, spec.id, spec.projectId, spec.goal, spec.prompt,
    spec.evidencePath, spec.expectedSha256, spec.adapter, spec.reserveUnits, spec.timeoutMs, spec.dueAt);
  }

  authorize(id: string, until: number): void {
    integer(until, 'approval expiry', this.now() + 1);
    this.transaction(() => this.authorizeLocked(this.task(id), until));
  }

  private authorizeLocked(task: Task, until: number): void {
    const project = this.project(task.projectId);
    if (project.paused || until <= task.dueAt) throw new Error('Project paused or approval expires before task is due');
    if (!['proposed','queued','blocked'].includes(task.status)) {
      throw new Error('Task cannot be authorized in its current state');
    }
    this.run(`UPDATE tasks SET status='queued',policyVersion=?,approvedUntil=? WHERE id=?`,
      project.policyVersion, until, task.id);
    this.run('UPDATE mandate_tasks SET override=1 WHERE taskId=?', task.id);
    this.event('task.authorized', task.id, { until, policyVersion: project.policyVersion });
  }

  retry(id: string, newId: string, adapter: string, reserveUnits: number): string {
    return this.transaction(() => {
      const task = this.task(id);
      if (!['failed','cancelled'].includes(task.status)) throw new Error('Only a settled failed or cancelled task can be retried');
      if (this.get(`SELECT g.id FROM plan_members pm JOIN goal_plans gp
        ON gp.source=pm.source AND gp.eventId=pm.eventId JOIN goals g ON g.id=gp.goalId
        WHERE pm.taskId=? AND g.closedAt IS NOT NULL`, id)) throw new Error('Cannot retry work for a closed goal');
      const spec = taskSpec({ ...task, id: newId, adapter, reserveUnits, dueAt: 0 });
      this.insertTask(spec);
      this.run('INSERT INTO task_retries VALUES (?,?)', id, newId);
      this.run('INSERT INTO task_dependencies SELECT ?,prerequisiteId FROM task_dependencies WHERE taskId=?', newId, id);
      this.run('UPDATE task_dependencies SET prerequisiteId=? WHERE prerequisiteId=?', newId, id);
      this.run('UPDATE plan_members SET taskId=? WHERE taskId=?', newId, id);
      this.event('task.retried', newId, { previousTask: id, adapter });
      return newId;
    });
  }

  private exposure(projectId?: string): number {
    const value = `SELECT coalesce(sum(CASE WHEN status IN ('running','unknown')
      THEN reserveUnits ELSE coalesce(usedUnits,0) END),0) AS units FROM dispatches`;
    return (projectId === undefined
      ? this.get<{units: number}>(value)
      : this.get<{units: number}>(value + ' WHERE projectId=?', projectId))!.units;
  }

  claim(owner: string, adapters: readonly AdapterName[]): Dispatch | undefined {
    if (!adapters.length) return undefined;
    return this.transaction(() => {
      this.expireLocked();
      const tasks = this.db.prepare(`SELECT t.* FROM tasks t JOIN projects p ON p.id=t.projectId
        WHERE t.status='queued' AND t.dueAt<=? AND t.adapter IN (${adapters.map(() => '?').join(',')})
        AND NOT EXISTS (SELECT 1 FROM dispatches d WHERE d.status IN ('running','unknown') AND (
          d.workspace=p.workspace OR instr(d.workspace,rtrim(p.workspace,?)||?)=1
          OR instr(p.workspace,rtrim(d.workspace,?)||?)=1))
        AND NOT EXISTS (SELECT 1 FROM task_dependencies dep JOIN tasks prior ON prior.id=dep.prerequisiteId
          WHERE dep.taskId=t.id AND prior.status<>'completed')
        ORDER BY t.dueAt,t.id LIMIT 100`).all(this.now(), ...adapters, sep, sep, sep, sep) as unknown as Task[];
      for (const task of tasks) {
        const project = this.project(task.projectId);
        const portfolio = this.get<{limitUnits: number | null}>('SELECT limitUnits FROM settings WHERE id=1')!.limitUnits;
        const reason = this.admissionBlock(task, project, portfolio);
        if (reason) {
          this.run("UPDATE tasks SET status='blocked' WHERE id=?", task.id);
          this.event('task.blocked', task.id, { reason });
          continue;
        }
        const dispatch = {
          id: randomUUID(), taskId: task.id, projectId: project.id, adapter: task.adapter, owner,
          workspace: project.workspace, reserveUnits: task.reserveUnits, timeoutMs: task.timeoutMs,
          leaseUntil: this.now() + 10_000,
        };
        this.run(`INSERT INTO dispatches(id,taskId,projectId,adapter,owner,workspace,reserveUnits,timeoutMs,leaseUntil,status)
          VALUES (?,?,?,?,?,?,?,?,?,'running')`, dispatch.id, dispatch.taskId, dispatch.projectId, dispatch.adapter,
        dispatch.owner, dispatch.workspace, dispatch.reserveUnits, dispatch.timeoutMs, dispatch.leaseUntil);
        this.run("UPDATE tasks SET status='running' WHERE id=?", task.id);
        this.event('dispatch.claimed', dispatch.id, { taskId: task.id, reserved: dispatch.reserveUnits });
        return dispatch;
      }
      return undefined;
    });
  }

  private admissionBlock(task: Task, project: Project, portfolio: number | null): string | undefined {
    if (!this.mandateAllows(task.id)) return 'Goal mandate expired or revoked';
    if (project.paused || task.policyVersion !== project.policyVersion || !task.approvedUntil ||
      task.approvedUntil <= this.now()) return 'Approval expired or project policy changed';
    if (this.exposure(project.id) + task.reserveUnits > project.limitUnits) return 'Project budget exceeded';
    if (portfolio !== null && this.exposure() + task.reserveUnits > portfolio) return 'Portfolio budget exceeded';
    return undefined;
  }

  observe(dispatch: Dispatch): 'owned' | 'cancel' | 'lost' {
    return this.transaction(() => {
      const row = this.get<{cancelRequested: number; taskId: string}>(`SELECT cancelRequested,taskId FROM dispatches
        WHERE id=? AND owner=? AND status='running' AND leaseUntil>?`, dispatch.id, dispatch.owner, this.now());
      if (!row) return 'lost';
      this.run('UPDATE dispatches SET leaseUntil=? WHERE id=?', this.now() + 10_000, dispatch.id);
      const task = this.task(row.taskId);
      const project = this.project(task.projectId);
      if (row.cancelRequested || project.paused || project.policyVersion !== task.policyVersion ||
        !this.mandateAllows(task.id) ||
        (task.approvedUntil ?? 0) <= this.now()) return 'cancel';
      return 'owned';
    });
  }

  recordSession(dispatch: Dispatch, sessionRef: string): void {
    required(sessionRef, 'session ID', 200);
    this.transaction(() => {
      const active = this.get(`UPDATE dispatches SET sessionRef=?
        WHERE id=? AND owner=? AND status='running' AND leaseUntil>? RETURNING id`,
        sessionRef, dispatch.id, dispatch.owner, this.now());
      if (!active) throw new Error('Dispatch no longer owns the session');
      this.event('dispatch.session', dispatch.id, { sessionRef });
    });
  }

  cancel(id: string): void {
    this.transaction(() => {
      const task = this.task(id);
      if (task.status === 'running') {
        this.run("UPDATE dispatches SET cancelRequested=1 WHERE taskId=? AND status='running'", id);
      } else if (['proposed','queued','blocked'].includes(task.status)) {
        this.run("UPDATE tasks SET status='cancelled' WHERE id=?", id);
      } else {
        throw new Error('Task cannot be cancelled in its current state');
      }
      this.event('task.cancel.requested', id, {});
    });
  }

  finish(dispatch: Dispatch, result: Result, proof?: {path: string; sha256: string}): boolean {
    return this.transaction(() => {
      const row = this.get<{cancelRequested: number; taskId: string; reserveUnits: number}>(`SELECT cancelRequested,taskId,reserveUnits FROM dispatches
        WHERE id=? AND owner=? AND status='running' AND leaseUntil>?`, dispatch.id, dispatch.owner, this.now());
      if (!row) return false;
      const task = this.task(row.taskId);
      const project = this.project(task.projectId);
      const stillAuthorized = !row.cancelRequested && !project.paused &&
        this.mandateAllows(task.id) &&
        project.policyVersion === task.policyVersion && (task.approvedUntil ?? 0) > this.now();
      const used = result.status === 'unknown' ? null : result.usedUnits;
      if (used !== null) integer(used, 'usedUnits', 0, 1_000_000_000);
      let status: string = result.status;
      if (status === 'succeeded') {
        if (!stillAuthorized) status = 'cancelled';
        else if (proof?.sha256 !== task.expectedSha256 || proof.path !== task.evidencePath) status = 'failed';
        else status = 'completed';
      }
      this.run('UPDATE dispatches SET status=?,usedUnits=?,sessionRef=coalesce(?,sessionRef) WHERE id=?', status, used ?? (
        status === 'unknown' ? null : row.reserveUnits), result.sessionRef ?? null, dispatch.id);
      this.run('UPDATE tasks SET status=? WHERE id=?', status, row.taskId);
      this.event('dispatch.finished', dispatch.id, { taskId: row.taskId, status, result, proof });
      if (status === 'completed') {
        const plan = this.get<{source: string; eventId: string}>(`
          SELECT member.source, member.eventId
          FROM plan_members member
          WHERE member.taskId=?
            AND NOT EXISTS (
              SELECT 1 FROM plan_members pending
              JOIN tasks task ON task.id=pending.taskId
              WHERE pending.source=member.source AND pending.eventId=member.eventId
                AND task.status<>'completed'
            )`, task.id);
        if (plan) {
          const verifiedArtifacts = this.db.prepare(`
            SELECT task.id AS taskId, task.evidencePath AS path, task.expectedSha256 AS sha256
            FROM plan_members member JOIN tasks task ON task.id=member.taskId
            WHERE member.source=? AND member.eventId=?
            ORDER BY member.position`).all(plan.source, plan.eventId);
          const check = result.engineeringCheck;
          const sequence = this.event('plan.completed', plan.eventId, {
            ...plan, projectId: task.projectId, lastTaskId: task.id, lastDispatchId: dispatch.id,
            verifiedArtifacts,
            ...(check && {engineeringCheck: {kind: check.kind, revision: check.revision, status: check.status}}),
          });
          const linked = this.get<{goalId: string}>(
            'SELECT goalId FROM goal_plans WHERE source=? AND eventId=?', plan.source, plan.eventId);
          if (linked) this.enqueuePlanningWake(linked.goalId, 'plan:' + sequence, sequence);
        }
      }
      return true;
    });
  }

  recover(): void { this.transaction(() => this.expireLocked()); }

  private expireLocked(): void {
    const expired = this.db.prepare("SELECT id,taskId FROM dispatches WHERE status='running' AND leaseUntil<=?")
      .all(this.now()) as Array<{id: string; taskId: string}>;
    for (const dispatch of expired) {
      this.run("UPDATE dispatches SET status='unknown' WHERE id=?", dispatch.id);
      this.run("UPDATE tasks SET status='unknown' WHERE id=?", dispatch.taskId);
      this.event('dispatch.lease_expired', dispatch.id, { taskId: dispatch.taskId });
    }
  }

  reconcile(dispatchId: string, knownUsedUnits: number, explanation: string): void {
    integer(knownUsedUnits, 'knownUsedUnits', 0, 1_000_000_000);
    required(explanation, 'reconciliation note', 4096);
    this.transaction(() => {
      const run = this.get<{taskId: string}>(`SELECT taskId FROM dispatches WHERE id=? AND status='unknown'`, dispatchId);
      if (!run) throw new Error('Only an unknown dispatch can be reconciled');
      this.run("UPDATE dispatches SET status='failed',usedUnits=? WHERE id=?", knownUsedUnits, dispatchId);
      this.run("UPDATE tasks SET status='failed' WHERE id=?", run.taskId);
      this.event('dispatch.reconciled', dispatchId, { knownUsedUnits, explanation });
    });
  }

  confirmUsage(input: unknown): {dispatchId: string; usedUnits: number; replayed: boolean} {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected a usage receipt object');
    const receipt = input as Record<string, unknown>;
    const dispatchId = required(receipt.dispatchId, 'dispatch ID', 200);
    const provider = required(receipt.provider, 'provider', 128);
    const receiptId = required(receipt.receiptId, 'receipt ID', 200);
    const usedUnits = integer(receipt.usedUnits, 'usedUnits', 0, 1_000_000_000);
    return this.transaction(() => {
      const duplicate = this.get<{dispatchId: string; usedUnits: number}>(
        'SELECT dispatchId,usedUnits FROM confirmed_usage WHERE provider=? AND receiptId=?', provider, receiptId);
      if (duplicate) {
        if (duplicate.dispatchId !== dispatchId || duplicate.usedUnits !== usedUnits) {
          throw new Error('Receipt conflicts with confirmed usage');
        }
        return {dispatchId, usedUnits, replayed: true};
      }
      const run = this.get<{status: string; usedUnits: number | null}>(
        'SELECT status,usedUnits FROM dispatches WHERE id=?', dispatchId);
      if (!run || !['completed','failed','cancelled'].includes(run.status)) {
        throw new Error('Usage can only be confirmed for a settled dispatch');
      }
      if (this.get('SELECT dispatchId FROM confirmed_usage WHERE dispatchId=?', dispatchId)) {
        throw new Error('Dispatch already has a confirmed receipt');
      }
      this.run('INSERT INTO confirmed_usage VALUES (?,?,?,?)', dispatchId, provider, receiptId, usedUnits);
      this.run('UPDATE dispatches SET usedUnits=? WHERE id=?', usedUnits, dispatchId);
      this.event('dispatch.usage.confirmed', dispatchId, {provider, receiptId, usedUnits, previousUnits: run.usedUnits});
      return {dispatchId, usedUnits, replayed: false};
    });
  }

  events(after = 0): unknown[] {
    integer(after, 'event cursor');
    return this.db.prepare('SELECT * FROM events WHERE sequence>? ORDER BY sequence LIMIT 100').all(after);
  }

  report(): unknown {
    this.db.exec('BEGIN');
    try {
      const projects = (this.db.prepare('SELECT * FROM projects ORDER BY id').all() as unknown as Project[])
        .map(project => ({ ...project, committedUnits: this.exposure(project.id) }));
      const report = {
        projects,
        goals: this.db.prepare('SELECT id,projectId,title,criteria,closedAt FROM goals ORDER BY id').all(),
        reportDelivery: this.get(`SELECT
          count(*) FILTER (WHERE deliveredAt IS NOT NULL) AS delivered,
          count(*) FILTER (WHERE deliveredAt IS NULL AND (attempts<5 OR leaseUntil>?)) AS pending,
          count(*) FILTER (WHERE deliveredAt IS NULL AND attempts>=5 AND (leaseUntil IS NULL OR leaseUntil<=?)) AS exhausted
          FROM report_outbox`, this.now(), this.now()),
        portfolio: { ...this.get('SELECT limitUnits FROM settings WHERE id=1') as object, committedUnits: this.exposure() },
        tasks: this.db.prepare('SELECT id,projectId,goal,adapter,dueAt,status FROM tasks ORDER BY id').all(),
        dispatches: this.db.prepare(`SELECT d.id,d.taskId,d.adapter,d.status,d.usedUnits,d.reserveUnits,d.sessionRef,
          u.provider AS usageProvider,u.receiptId AS usageReceiptId FROM dispatches d
          LEFT JOIN confirmed_usage u ON u.dispatchId=d.id ORDER BY d.rowid`).all(),
        attention: this.db.prepare(`SELECT projectId,status,count(*) AS count FROM tasks t
          WHERE status IN ('proposed','blocked','unknown','failed')
          AND NOT EXISTS (SELECT 1 FROM task_retries r WHERE r.previousTask=t.id)
          GROUP BY projectId,status ORDER BY projectId,status`).all(),
      };
      this.db.exec('COMMIT');
      return report;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}

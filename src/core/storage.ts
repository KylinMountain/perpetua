import { ticketTrashMigration } from './ticket-trash.js';
import { designWorkMigration, discussionMigration, workshopMigration, workshopReviewMigration } from './design-work-schema.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { backup, DatabaseSync } from 'node:sqlite';
import { engineeringEditorialHandoffWaitMigration } from './engineering-editorial-handoff.js';
import { executionProtocolMigration } from './execution-protocol.js';
import { dshReceiptChecksMigration } from './dsh-receipt-checks.js';
import { pikaMessageMigration, pikaMessageQuoteMigration, pikaProviderReceiptMigration, pikaWebOnlyRelayMigration } from './pika-message-store.js';
import { pikaDelegationMigration } from './pika-delegation.js';
import { channelDraftsMigration, operationsResearchHandoffMigration } from '../business/editorial/index.js';
import { recoveryState } from './recovery-state.js';
import { employeeTeamMigration } from './employee-team-schema.js';
import { deliveryReviewMigration } from './delivery-review-schema.js';
import { ideaExplorationMigration } from '../business/lab/index.js';
import { secretaryTeamMigration } from './secretary-team-schema.js';
import { workRequestAssignmentMigration } from './work-request-assignment-schema.js';
import { workspaceRegistryMigration } from './workspace-registry-schema.js';
import { cancelledPublicationDecisionsMigration, operationsPublicationMigration, uploadReconciliationMigration } from '../business/editorial/index.js';

const migrations = [
  `
  CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE projects (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    title TEXT NOT NULL,
    workspace TEXT NOT NULL,
    steward_id TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK(state IN ('draft', 'active', 'paused')),
    version INTEGER NOT NULL CHECK(version > 0),
    priority INTEGER NOT NULL CHECK(priority BETWEEN 0 AND 3),
    purpose TEXT,
    report_interval_ms INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id, id)
  ) STRICT;

  CREATE TABLE goals (
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    id TEXT NOT NULL,
    title TEXT NOT NULL,
    baseline TEXT NOT NULL,
    target TEXT NOT NULL,
    criteria TEXT NOT NULL CHECK(json_valid(criteria)),
    review_interval_ms INTEGER NOT NULL CHECK(review_interval_ms > 0),
    version INTEGER NOT NULL CHECK(version > 0),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id, project_id, id),
    FOREIGN KEY(owner_id, project_id) REFERENCES projects(owner_id, id)
  ) STRICT;

  CREATE TABLE mandates (
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    action TEXT NOT NULL,
    max_units INTEGER NOT NULL CHECK(max_units > 0),
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    version INTEGER NOT NULL CHECK(version > 0),
    PRIMARY KEY(owner_id, project_id, goal_id),
    FOREIGN KEY(owner_id, project_id, goal_id) REFERENCES goals(owner_id, project_id, id)
  ) STRICT;

  CREATE TABLE budget_accounts (
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    limit_units INTEGER NOT NULL CHECK(limit_units >= 0),
    PRIMARY KEY(owner_id, project_id),
    FOREIGN KEY(owner_id, project_id) REFERENCES projects(owner_id, id)
  ) STRICT;

  CREATE TABLE wakeups (
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK(generation > 0),
    due_at INTEGER NOT NULL,
    reasons TEXT NOT NULL CHECK(json_valid(reasons)),
    PRIMARY KEY(owner_id, project_id),
    FOREIGN KEY(owner_id, project_id) REFERENCES projects(owner_id, id)
  ) STRICT;
  CREATE INDEX wakeups_due ON wakeups(due_at);

  CREATE TABLE decisions (
    id TEXT PRIMARY KEY,
    actor_id TEXT NOT NULL,
    command_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    type TEXT NOT NULL,
    digest TEXT NOT NULL,
    verdict TEXT NOT NULL CHECK(verdict IN ('allow', 'deny')),
    reason TEXT NOT NULL,
    entity_version INTEGER,
    recorded_at INTEGER NOT NULL,
    UNIQUE(actor_id, command_id)
  ) STRICT;

  CREATE TABLE outbox (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    type TEXT NOT NULL,
    occurred_at INTEGER NOT NULL,
    correlation_id TEXT NOT NULL,
    payload TEXT NOT NULL CHECK(json_valid(payload)),
    FOREIGN KEY(owner_id, project_id) REFERENCES projects(owner_id, id)
  ) STRICT;
  CREATE INDEX outbox_owner_cursor ON outbox(owner_id, sequence);
  `,
  `
  ALTER TABLE wakeups ADD COLUMN pending INTEGER NOT NULL DEFAULT 1 CHECK(pending IN (0, 1));
  ALTER TABLE wakeups ADD COLUMN claim_token TEXT;
  ALTER TABLE wakeups ADD COLUMN claim_expires_at INTEGER;

  CREATE TABLE plans (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    goal_version INTEGER NOT NULL,
    wake_generation INTEGER NOT NULL,
    justification TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(owner_id, project_id, id),
    FOREIGN KEY(owner_id, project_id, goal_id) REFERENCES goals(owner_id, project_id, id)
  ) STRICT;

  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    plan_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    goal_version INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('queued', 'running', 'verifying', 'accepted', 'failed', 'cancelled', 'unknown')),
    criteria TEXT NOT NULL CHECK(json_valid(criteria)),
    instruction TEXT NOT NULL,
    mandate_version INTEGER NOT NULL,
    reserve_units INTEGER NOT NULL CHECK(reserve_units > 0),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(owner_id, project_id, id),
    FOREIGN KEY(owner_id, project_id, plan_id) REFERENCES plans(owner_id, project_id, id),
    FOREIGN KEY(owner_id, project_id, goal_id) REFERENCES goals(owner_id, project_id, id)
  ) STRICT;
  CREATE UNIQUE INDEX task_active_goal_version ON tasks(owner_id, project_id, goal_id, goal_version)
    WHERE state!='cancelled';

  CREATE TABLE dispatches (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    attempt INTEGER NOT NULL CHECK(attempt > 0),
    operation_id TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK(state IN ('queued', 'running', 'succeeded', 'failed', 'cancelled', 'unknown')),
    lease_epoch INTEGER NOT NULL DEFAULT 0,
    lease_expires_at INTEGER,
    launch_committed_at INTEGER,
    artifact_ref TEXT,
    UNIQUE(owner_id, project_id, id),
    UNIQUE(task_id, attempt),
    FOREIGN KEY(owner_id, project_id, task_id) REFERENCES tasks(owner_id, project_id, id)
  ) STRICT;
  CREATE INDEX dispatch_ready ON dispatches(state, lease_expires_at);

  CREATE TABLE reservations (
    dispatch_id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK(amount > 0),
    used INTEGER CHECK(used >= 0),
    state TEXT NOT NULL CHECK(state IN ('held', 'settled', 'released', 'pending_reconciliation')),
    FOREIGN KEY(owner_id, project_id, dispatch_id) REFERENCES dispatches(owner_id, project_id, id)
  ) STRICT;
  CREATE INDEX reservations_scope ON reservations(owner_id, project_id);

  CREATE TABLE evaluations (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL UNIQUE,
    dispatch_id TEXT NOT NULL,
    verifier TEXT NOT NULL,
    verdict TEXT NOT NULL CHECK(verdict IN ('accepted', 'failed')),
    reason TEXT NOT NULL,
    artifact_ref TEXT,
    evidence_hash TEXT,
    recorded_at INTEGER NOT NULL,
    UNIQUE(owner_id, project_id, id),
    FOREIGN KEY(owner_id, project_id, task_id) REFERENCES tasks(owner_id, project_id, id),
    FOREIGN KEY(owner_id, project_id, dispatch_id) REFERENCES dispatches(owner_id, project_id, id)
  ) STRICT;

  CREATE TABLE outcomes (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    goal_version INTEGER NOT NULL,
    evaluation_id TEXT NOT NULL UNIQUE,
    contribution TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    FOREIGN KEY(owner_id, project_id, goal_id) REFERENCES goals(owner_id, project_id, id),
    FOREIGN KEY(owner_id, project_id, evaluation_id) REFERENCES evaluations(owner_id, project_id, id)
  ) STRICT;
  `,
  `
  CREATE TABLE employees (
    owner_id TEXT PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    UNIQUE(owner_id, id)
  ) STRICT;

  CREATE TABLE responsibilities (
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    id TEXT NOT NULL UNIQUE,
    employee_id TEXT NOT NULL,
    charter_revision INTEGER NOT NULL CHECK(charter_revision > 0),
    generation INTEGER NOT NULL CHECK(generation > 0),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id, project_id),
    FOREIGN KEY(owner_id, project_id) REFERENCES projects(owner_id, id),
    FOREIGN KEY(owner_id, employee_id) REFERENCES employees(owner_id, id)
  ) STRICT;
  INSERT INTO employees SELECT owner_id, lower(hex(randomblob(16))), min(created_at)
    FROM projects WHERE state IN ('active', 'paused') GROUP BY owner_id;
  INSERT INTO responsibilities SELECT p.owner_id, p.id, p.steward_id, e.id, 1, 1, p.created_at, p.updated_at
    FROM projects p JOIN employees e ON e.owner_id=p.owner_id WHERE p.state IN ('active', 'paused');

  CREATE TABLE ideas (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    proposed_project_id TEXT NOT NULL,
    text TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version > 0),
    created_at INTEGER NOT NULL,
    converted_project_id TEXT,
    PRIMARY KEY(owner_id, id),
    FOREIGN KEY(owner_id, converted_project_id) REFERENCES projects(owner_id, id)
  ) STRICT;

  ALTER TABLE goals ADD COLUMN kind TEXT NOT NULL DEFAULT 'achievement'
    CHECK(kind IN ('achievement','maintenance','growth','research','recurring','exploratory'));
  CREATE UNIQUE INDEX outcomes_scope_id ON outcomes(owner_id, project_id, id);
  CREATE TABLE goal_achievements (
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    goal_version INTEGER NOT NULL,
    outcome_id TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id, project_id, goal_id, goal_version),
    FOREIGN KEY(owner_id, project_id, goal_id) REFERENCES goals(owner_id, project_id, id),
    FOREIGN KEY(owner_id, project_id, outcome_id) REFERENCES outcomes(owner_id, project_id, id)
  ) STRICT;

  CREATE TABLE commitments (
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    goal_version INTEGER NOT NULL,
    deliverable TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    evaluation_id TEXT,
    PRIMARY KEY(owner_id, project_id, id),
    FOREIGN KEY(owner_id, project_id) REFERENCES responsibilities(owner_id, project_id),
    FOREIGN KEY(owner_id, project_id, goal_id) REFERENCES goals(owner_id, project_id, id),
    FOREIGN KEY(owner_id, project_id, evaluation_id) REFERENCES evaluations(owner_id, project_id, id)
  ) STRICT;

  CREATE TRIGGER dispatch_state_guard BEFORE UPDATE OF state ON dispatches
  WHEN OLD.state<>NEW.state AND NOT (
    (OLD.state='queued' AND NEW.state IN ('running','cancelled'))
    OR (OLD.state='running' AND NEW.state IN ('succeeded','failed','cancelled','unknown'))
  ) BEGIN SELECT RAISE(ABORT, 'invalid dispatch transition'); END;

  CREATE TRIGGER task_state_guard BEFORE UPDATE OF state ON tasks
  WHEN OLD.state<>NEW.state AND NOT (
    (OLD.state='queued' AND NEW.state IN ('running','cancelled'))
    OR (OLD.state='running' AND NEW.state IN ('verifying','failed','cancelled','unknown'))
    OR (OLD.state='verifying' AND NEW.state IN ('accepted','failed'))
  ) BEGIN SELECT RAISE(ABORT, 'invalid task transition'); END;
  `,
  `
  CREATE TABLE dispatches_next (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    attempt INTEGER NOT NULL CHECK(attempt > 0),
    operation_id TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK(state IN ('queued','claimed','running','succeeded','failed','cancelled','unknown')),
    lease_epoch INTEGER NOT NULL DEFAULT 0,
    lease_expires_at INTEGER,
    lease_owner TEXT,
    launch_committed_at INTEGER,
    artifact_ref TEXT,
    UNIQUE(owner_id, project_id, id),
    UNIQUE(task_id, attempt),
    FOREIGN KEY(owner_id, project_id, task_id) REFERENCES tasks(owner_id, project_id, id)
  ) STRICT;
  INSERT INTO dispatches_next (id,owner_id,project_id,task_id,attempt,operation_id,state,
    lease_epoch,lease_expires_at,launch_committed_at,artifact_ref)
    SELECT id,owner_id,project_id,task_id,attempt,operation_id,state,lease_epoch,
      lease_expires_at,launch_committed_at,artifact_ref FROM dispatches;
  DROP TABLE dispatches;
  ALTER TABLE dispatches_next RENAME TO dispatches;
  CREATE INDEX dispatch_ready ON dispatches(state, lease_expires_at);
  CREATE TRIGGER dispatch_state_guard BEFORE UPDATE OF state ON dispatches
  WHEN OLD.state<>NEW.state AND NOT (
    (OLD.state='queued' AND NEW.state IN ('claimed','cancelled'))
    OR (OLD.state='claimed' AND NEW.state IN ('queued','running','cancelled'))
    OR (OLD.state='running' AND NEW.state IN ('succeeded','failed','cancelled','unknown'))
  ) BEGIN SELECT RAISE(ABORT, 'invalid dispatch transition'); END;
  `,
  `
  DROP INDEX task_active_goal_version;
  CREATE UNIQUE INDEX task_active_goal_version ON tasks(owner_id, project_id, goal_id, goal_version)
    WHERE state!='cancelled' AND json_extract(criteria, '$.kind')='fixtureValue';

  CREATE TABLE content_revisions (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, id TEXT NOT NULL,
    body TEXT NOT NULL, digest TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id, project_id, id),
    FOREIGN KEY(owner_id, project_id) REFERENCES projects(owner_id,id)
  ) STRICT;
  CREATE TRIGGER content_revision_immutable BEFORE UPDATE ON content_revisions
    BEGIN SELECT RAISE(ABORT, 'content revision is immutable'); END;

  CREATE TABLE publications (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, id TEXT NOT NULL,
    goal_id TEXT NOT NULL, goal_version INTEGER NOT NULL, revision_id TEXT NOT NULL, channel_id TEXT NOT NULL,
    charter_revision INTEGER NOT NULL, digest TEXT NOT NULL, expires_at INTEGER NOT NULL,
    windows TEXT NOT NULL CHECK(json_valid(windows)), created_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('proposed','authorized','publishing','published','unknown','cancelled')),
    task_id TEXT UNIQUE,
    PRIMARY KEY(owner_id, project_id, id),
    FOREIGN KEY(owner_id, project_id, goal_id) REFERENCES goals(owner_id,project_id,id),
    FOREIGN KEY(owner_id, project_id, revision_id) REFERENCES content_revisions(owner_id,project_id,id),
    FOREIGN KEY(owner_id, project_id, task_id) REFERENCES tasks(owner_id,project_id,id)
  ) STRICT;
  CREATE TRIGGER publication_state_guard BEFORE UPDATE OF state ON publications
  WHEN OLD.state<>NEW.state AND NOT (
    (OLD.state='proposed' AND NEW.state IN ('authorized','cancelled'))
    OR (OLD.state='authorized' AND NEW.state IN ('publishing','cancelled'))
    OR (OLD.state='publishing' AND NEW.state IN ('published','unknown'))
  ) BEGIN SELECT RAISE(ABORT, 'invalid publication transition'); END;

  CREATE TABLE publication_receipts (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, publication_id TEXT NOT NULL,
    channel_id TEXT NOT NULL, external_id TEXT NOT NULL, published_at INTEGER NOT NULL,
    evaluation_id TEXT NOT NULL UNIQUE,
    PRIMARY KEY(owner_id, project_id, publication_id),
    UNIQUE(owner_id, channel_id, external_id),
    FOREIGN KEY(owner_id, project_id, publication_id) REFERENCES publications(owner_id,project_id,id),
    FOREIGN KEY(owner_id, project_id, evaluation_id) REFERENCES evaluations(owner_id,project_id,id)
  ) STRICT;
  CREATE TRIGGER publication_requires_receipt BEFORE UPDATE OF state ON publications
  WHEN NEW.state='published' AND NOT EXISTS (
    SELECT 1 FROM publication_receipts r JOIN evaluations e ON e.id=r.evaluation_id
      WHERE r.owner_id=NEW.owner_id AND r.project_id=NEW.project_id AND r.publication_id=NEW.id
        AND r.channel_id=NEW.channel_id AND e.task_id=NEW.task_id AND e.verdict='accepted'
  ) BEGIN SELECT RAISE(ABORT, 'publication requires a verified receipt'); END;

  CREATE TABLE measurement_specs (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, commitment_id TEXT NOT NULL, publication_id TEXT NOT NULL,
    metric_version TEXT NOT NULL, window_end INTEGER NOT NULL, retry_deadline INTEGER NOT NULL, task_id TEXT UNIQUE,
    PRIMARY KEY(owner_id, project_id, commitment_id),
    UNIQUE(owner_id, project_id, publication_id, metric_version, window_end),
    FOREIGN KEY(owner_id, project_id, commitment_id) REFERENCES commitments(owner_id,project_id,id),
    FOREIGN KEY(owner_id, project_id, publication_id) REFERENCES publication_receipts(owner_id,project_id,publication_id),
    FOREIGN KEY(owner_id, project_id, task_id) REFERENCES tasks(owner_id,project_id,id)
  ) STRICT;
  CREATE INDEX measurements_due ON measurement_specs(owner_id, project_id, window_end);
  CREATE TABLE fixture_metric_observations (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, commitment_id TEXT NOT NULL,
    evaluation_id TEXT NOT NULL UNIQUE, value INTEGER NOT NULL CHECK(value=1), observed_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id, project_id, commitment_id),
    FOREIGN KEY(owner_id, project_id, commitment_id) REFERENCES measurement_specs(owner_id,project_id,commitment_id),
    FOREIGN KEY(owner_id, project_id, evaluation_id) REFERENCES evaluations(owner_id,project_id,id)
  ) STRICT;
  `,
  `
  CREATE TABLE fixture_publication_reconciliation (
    dispatch_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, project_id TEXT NOT NULL,
    checks INTEGER NOT NULL DEFAULT 0 CHECK(checks >= 0), check_limit INTEGER NOT NULL DEFAULT 3 CHECK(check_limit >= checks),
    due_at INTEGER, last_reason TEXT, evidence_hash TEXT,
    FOREIGN KEY(owner_id,project_id,dispatch_id) REFERENCES dispatches(owner_id,project_id,id)
  ) STRICT;
  CREATE INDEX fixture_publication_rechecks_due ON fixture_publication_reconciliation(due_at) WHERE due_at IS NOT NULL;
  INSERT INTO fixture_publication_reconciliation (dispatch_id,owner_id,project_id,due_at)
    SELECT d.id,d.owner_id,d.project_id,0 FROM dispatches d JOIN publications p ON p.task_id=d.task_id
    JOIN reservations r ON r.dispatch_id=d.id JOIN tasks t ON t.id=d.task_id
    WHERE p.state='unknown' AND d.launch_committed_at IS NOT NULL AND (
      (d.state='unknown' AND t.state='unknown' AND r.state='pending_reconciliation')
      OR (d.state='succeeded' AND t.state='failed' AND r.state='settled')
    );

  -- Keep prior rejection evidence when a v5 receipt is verified on recheck.
  DROP TRIGGER publication_requires_receipt;
  CREATE TABLE evaluations_next (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, project_id TEXT NOT NULL,
    task_id TEXT NOT NULL, dispatch_id TEXT NOT NULL, verifier TEXT NOT NULL,
    verdict TEXT NOT NULL CHECK(verdict IN ('accepted','failed')), reason TEXT NOT NULL,
    artifact_ref TEXT, evidence_hash TEXT, recorded_at INTEGER NOT NULL,
    UNIQUE(owner_id,project_id,id),
    FOREIGN KEY(owner_id,project_id,task_id) REFERENCES tasks(owner_id,project_id,id),
    FOREIGN KEY(owner_id,project_id,dispatch_id) REFERENCES dispatches(owner_id,project_id,id)
  ) STRICT;
  INSERT INTO evaluations_next SELECT * FROM evaluations;
  DROP TABLE evaluations;
  ALTER TABLE evaluations_next RENAME TO evaluations;
  CREATE UNIQUE INDEX evaluation_accepted_task ON evaluations(task_id) WHERE verdict='accepted';
  CREATE TRIGGER publication_requires_receipt BEFORE UPDATE OF state ON publications
  WHEN NEW.state='published' AND NOT EXISTS (
    SELECT 1 FROM publication_receipts r JOIN evaluations e ON e.id=r.evaluation_id
      WHERE r.owner_id=NEW.owner_id AND r.project_id=NEW.project_id AND r.publication_id=NEW.id
        AND r.channel_id=NEW.channel_id AND e.task_id=NEW.task_id AND e.verdict='accepted'
  ) BEGIN SELECT RAISE(ABORT, 'publication requires a verified receipt'); END;

  DROP TRIGGER dispatch_state_guard;
  CREATE TRIGGER dispatch_state_guard BEFORE UPDATE OF state ON dispatches
  WHEN OLD.state<>NEW.state AND NOT (
    (OLD.state='queued' AND NEW.state IN ('claimed','cancelled'))
    OR (OLD.state='claimed' AND NEW.state IN ('queued','running','cancelled'))
    OR (OLD.state='running' AND NEW.state IN ('succeeded','failed','cancelled','unknown'))
    OR (OLD.state='unknown' AND NEW.state='succeeded' AND EXISTS (
      SELECT 1 FROM fixture_publication_reconciliation q
      WHERE q.dispatch_id=OLD.id AND q.evidence_hash IS NOT NULL
    ))
  ) BEGIN SELECT RAISE(ABORT, 'invalid dispatch transition'); END;

  -- Only the migration can reclassify the historic failed task; subsequent
  -- changes remain subject to the ongoing state guard.
  DROP TRIGGER task_state_guard;
  UPDATE tasks SET state='unknown' WHERE state='failed' AND EXISTS (
    SELECT 1 FROM dispatches d JOIN fixture_publication_reconciliation q ON q.dispatch_id=d.id WHERE d.task_id=tasks.id
  );
  CREATE TRIGGER task_state_guard BEFORE UPDATE OF state ON tasks
  WHEN OLD.state<>NEW.state AND NOT (
    (OLD.state='queued' AND NEW.state IN ('running','cancelled'))
    OR (OLD.state='running' AND NEW.state IN ('verifying','failed','cancelled','unknown'))
    OR (OLD.state='verifying' AND NEW.state IN ('accepted','failed'))
    OR (OLD.state='verifying' AND NEW.state='unknown' AND EXISTS (
      SELECT 1 FROM dispatches d JOIN fixture_publication_reconciliation q ON q.dispatch_id=d.id
      WHERE d.task_id=OLD.id AND d.state='succeeded' AND q.evidence_hash IS NULL
    ))
    OR (OLD.state='unknown' AND NEW.state='verifying' AND EXISTS (
      SELECT 1 FROM dispatches d JOIN fixture_publication_reconciliation q ON q.dispatch_id=d.id
      WHERE d.task_id=OLD.id AND d.state='succeeded' AND q.evidence_hash IS NOT NULL
    ))
  ) BEGIN SELECT RAISE(ABORT, 'invalid task transition'); END;

  DROP TRIGGER publication_state_guard;
  CREATE TRIGGER publication_state_guard BEFORE UPDATE OF state ON publications
  WHEN OLD.state<>NEW.state AND NOT (
    (OLD.state='proposed' AND NEW.state IN ('authorized','cancelled'))
    OR (OLD.state='authorized' AND NEW.state IN ('publishing','cancelled'))
    OR (OLD.state='publishing' AND NEW.state IN ('published','unknown'))
    OR (OLD.state='unknown' AND NEW.state='published')
  ) BEGIN SELECT RAISE(ABORT, 'invalid publication transition'); END;
  `,
  `
  CREATE TABLE fixture_metric_revisions (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, commitment_id TEXT NOT NULL,
    source_revision INTEGER NOT NULL CHECK(source_revision>0), supersedes_revision INTEGER,
    quality TEXT NOT NULL CHECK(quality IN ('known','unknown')), value INTEGER CHECK(value IN (0,1)),
    unknown_reason TEXT, observed_at INTEGER NOT NULL, recorded_at INTEGER NOT NULL,
    evidence_digest TEXT, receipt_digest TEXT, evaluation_id TEXT UNIQUE,
    PRIMARY KEY(owner_id,project_id,commitment_id,source_revision),
    CHECK((quality='known' AND value IS NOT NULL AND unknown_reason IS NULL)
      OR (quality='unknown' AND value IS NULL AND unknown_reason IS NOT NULL)),
    CHECK((source_revision=1 AND supersedes_revision IS NULL AND evaluation_id IS NOT NULL)
      OR (source_revision>1 AND supersedes_revision IS NOT NULL AND supersedes_revision>0 AND supersedes_revision<source_revision
        AND evidence_digest IS NOT NULL AND receipt_digest IS NOT NULL AND evaluation_id IS NULL)),
    FOREIGN KEY(owner_id,project_id,commitment_id) REFERENCES measurement_specs(owner_id,project_id,commitment_id),
    FOREIGN KEY(owner_id,project_id,evaluation_id) REFERENCES evaluations(owner_id,project_id,id),
    FOREIGN KEY(owner_id,project_id,commitment_id,supersedes_revision)
      REFERENCES fixture_metric_revisions(owner_id,project_id,commitment_id,source_revision)
  ) STRICT;

  CREATE TABLE fixture_measurement_reports (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, id TEXT NOT NULL, commitment_id TEXT NOT NULL,
    source_revision INTEGER NOT NULL, supersedes_report_id TEXT, created_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,project_id,id),
    UNIQUE(owner_id,project_id,commitment_id,source_revision),
    UNIQUE(owner_id,project_id,commitment_id,id),
    FOREIGN KEY(owner_id,project_id,commitment_id,source_revision)
      REFERENCES fixture_metric_revisions(owner_id,project_id,commitment_id,source_revision),
    FOREIGN KEY(owner_id,project_id,commitment_id,supersedes_report_id)
      REFERENCES fixture_measurement_reports(owner_id,project_id,commitment_id,id)
  ) STRICT;
  CREATE INDEX fixture_reports_by_owner ON fixture_measurement_reports(owner_id);

  INSERT INTO fixture_metric_revisions
    (owner_id,project_id,commitment_id,source_revision,quality,value,observed_at,recorded_at,evidence_digest,evaluation_id)
    SELECT m.owner_id,m.project_id,m.commitment_id,1,'known',m.value,m.observed_at,e.recorded_at,e.evidence_hash,e.id
    FROM fixture_metric_observations m JOIN evaluations e ON e.id=m.evaluation_id;
  INSERT INTO fixture_measurement_reports (owner_id,project_id,id,commitment_id,source_revision,created_at)
    SELECT owner_id,project_id,lower(hex(randomblob(16))),commitment_id,source_revision,recorded_at FROM fixture_metric_revisions;
  DROP TABLE fixture_metric_observations;

  CREATE TRIGGER fixture_metric_revision_immutable BEFORE UPDATE ON fixture_metric_revisions
    BEGIN SELECT RAISE(ABORT, 'metric revision is immutable'); END;
  CREATE TRIGGER fixture_metric_revision_retained BEFORE DELETE ON fixture_metric_revisions
    BEGIN SELECT RAISE(ABORT, 'metric revision is immutable'); END;
  CREATE TRIGGER fixture_measurement_report_immutable BEFORE UPDATE ON fixture_measurement_reports
    BEGIN SELECT RAISE(ABORT, 'measurement report is immutable'); END;
  CREATE TRIGGER fixture_measurement_report_retained BEFORE DELETE ON fixture_measurement_reports
    BEGIN SELECT RAISE(ABORT, 'measurement report is immutable'); END;
  `,
  `
  CREATE TABLE fixture_sources (
    owner_id TEXT NOT NULL, id TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0 CHECK(cursor>=0),
    highest_sequence INTEGER NOT NULL DEFAULT 0 CHECK(highest_sequence>=cursor), last_received_at INTEGER,
    PRIMARY KEY(owner_id,id)
  ) STRICT;

  CREATE TABLE fixture_source_grants (
    owner_id TEXT NOT NULL, source_id TEXT NOT NULL, project_id TEXT NOT NULL,
    max_age_ms INTEGER NOT NULL CHECK(max_age_ms>0), start_after INTEGER NOT NULL CHECK(start_after>=0),
    PRIMARY KEY(owner_id,source_id,project_id),
    FOREIGN KEY(owner_id,source_id) REFERENCES fixture_sources(owner_id,id),
    FOREIGN KEY(owner_id,project_id) REFERENCES projects(owner_id,id)
  ) STRICT;

  CREATE TABLE fixture_source_inbox (
    owner_id TEXT NOT NULL, source_id TEXT NOT NULL, event_id TEXT NOT NULL, source_sequence INTEGER NOT NULL CHECK(source_sequence>0),
    digest TEXT NOT NULL, evidence_digest TEXT NOT NULL, text TEXT NOT NULL, observed_at INTEGER NOT NULL,
    captured_at INTEGER NOT NULL, project_count INTEGER NOT NULL CHECK(project_count>0),
    PRIMARY KEY(owner_id,source_id,event_id),
    UNIQUE(owner_id,source_id,source_sequence),
    FOREIGN KEY(owner_id,source_id) REFERENCES fixture_sources(owner_id,id)
  ) STRICT;

  CREATE TABLE fixture_source_conflicts (
    owner_id TEXT NOT NULL, source_id TEXT NOT NULL, event_id TEXT NOT NULL, source_sequence INTEGER NOT NULL,
    digest TEXT NOT NULL, reason TEXT NOT NULL, recorded_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,source_id,event_id,source_sequence,digest),
    FOREIGN KEY(owner_id,source_id) REFERENCES fixture_sources(owner_id,id)
  ) STRICT;
  CREATE TRIGGER fixture_source_contiguous_cursor BEFORE UPDATE OF cursor ON fixture_sources
  WHEN NEW.cursor<>OLD.cursor+1 OR NOT EXISTS (
    SELECT 1 FROM fixture_source_inbox i
    WHERE i.owner_id=OLD.owner_id AND i.source_id=OLD.id AND i.source_sequence=NEW.cursor
  ) BEGIN SELECT RAISE(ABORT, 'source cursor requires a contiguous inbox receipt'); END;
  CREATE TRIGGER fixture_source_inbox_immutable BEFORE UPDATE ON fixture_source_inbox
    BEGIN SELECT RAISE(ABORT, 'source inbox receipt is immutable'); END;

  CREATE TABLE fixture_source_observations (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, owner_id TEXT NOT NULL, project_id TEXT NOT NULL,
    source_id TEXT NOT NULL, event_id TEXT NOT NULL, fresh_until INTEGER NOT NULL,
    UNIQUE(owner_id,project_id,source_id,event_id),
    FOREIGN KEY(owner_id,project_id) REFERENCES projects(owner_id,id),
    FOREIGN KEY(owner_id,source_id,event_id) REFERENCES fixture_source_inbox(owner_id,source_id,event_id)
  ) STRICT;
  CREATE INDEX fixture_observations_by_owner ON fixture_source_observations(owner_id,sequence);
  CREATE INDEX fixture_observations_by_project ON fixture_source_observations(owner_id,project_id,sequence);
  CREATE TABLE fixture_plan_observations (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, plan_id TEXT NOT NULL,
    source_id TEXT NOT NULL, event_id TEXT NOT NULL,
    PRIMARY KEY(owner_id,project_id,plan_id,source_id,event_id),
    FOREIGN KEY(owner_id,project_id,plan_id) REFERENCES plans(owner_id,project_id,id),
    FOREIGN KEY(owner_id,project_id,source_id,event_id)
      REFERENCES fixture_source_observations(owner_id,project_id,source_id,event_id)
  ) STRICT;
  `,
  `
  CREATE TABLE local_placements (
    dispatch_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, project_id TEXT NOT NULL,
    node_id TEXT NOT NULL, capability_version TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('held','release_pending','released')),
    updated_at INTEGER NOT NULL,
    FOREIGN KEY(owner_id,project_id,dispatch_id) REFERENCES dispatches(owner_id,project_id,id)
  ) STRICT;
  CREATE INDEX local_placement_capacity ON local_placements(node_id,state);
  INSERT INTO local_placements
    SELECT id,owner_id,project_id,'local-fixture','pre-placement',
      CASE WHEN state='unknown' THEN 'release_pending' ELSE 'held' END,coalesce(launch_committed_at,0)
    FROM dispatches WHERE state IN ('claimed','running','unknown');
  CREATE TRIGGER local_placement_state_guard BEFORE UPDATE OF state ON local_placements
  WHEN OLD.state<>NEW.state AND NOT (
    (OLD.state='held' AND NEW.state IN ('release_pending','released'))
    OR (OLD.state='release_pending' AND NEW.state='released')
    OR (OLD.state='released' AND NEW.state='held')
  ) BEGIN SELECT RAISE(ABORT, 'invalid local placement transition'); END;
  `,
  `
  CREATE TABLE goal_cadences (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, goal_id TEXT NOT NULL, goal_version INTEGER NOT NULL,
    period_ms INTEGER NOT NULL CHECK(period_ms>0), deliverable TEXT NOT NULL,
    PRIMARY KEY(owner_id,project_id,goal_id,goal_version),
    FOREIGN KEY(owner_id,project_id,goal_id) REFERENCES goals(owner_id,project_id,id)
  ) STRICT;

  CREATE TABLE commitment_windows (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, goal_id TEXT NOT NULL, goal_version INTEGER NOT NULL,
    window_start INTEGER NOT NULL, window_end INTEGER NOT NULL CHECK(window_end>window_start),
    commitment_id TEXT NOT NULL, task_id TEXT UNIQUE,
    PRIMARY KEY(owner_id,project_id,goal_id,goal_version,window_end),
    UNIQUE(owner_id,project_id,commitment_id),
    FOREIGN KEY(owner_id,project_id,goal_id,goal_version) REFERENCES goal_cadences(owner_id,project_id,goal_id,goal_version),
    FOREIGN KEY(owner_id,project_id,commitment_id) REFERENCES commitments(owner_id,project_id,id),
    FOREIGN KEY(owner_id,project_id,task_id) REFERENCES tasks(owner_id,project_id,id)
  ) STRICT;
  `,
  `
  CREATE TABLE project_brief_schedule (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL,
    interval_ms INTEGER NOT NULL CHECK(interval_ms>0),
    next_at INTEGER NOT NULL, last_event_sequence INTEGER NOT NULL DEFAULT 0 CHECK(last_event_sequence>=0),
    PRIMARY KEY(owner_id,project_id),
    FOREIGN KEY(owner_id,project_id) REFERENCES projects(owner_id,id)
  ) STRICT;
  CREATE INDEX project_brief_schedule_due ON project_brief_schedule(next_at);
  CREATE INDEX outbox_project_cursor ON outbox(owner_id,project_id,sequence);
  INSERT INTO project_brief_schedule (owner_id,project_id,interval_ms,next_at)
    SELECT owner_id,id,report_interval_ms,min(updated_at+report_interval_ms,9007199254740991)
    FROM projects WHERE state IN ('active','paused') AND report_interval_ms IS NOT NULL;

  CREATE TABLE project_briefs (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE, owner_id TEXT NOT NULL, project_id TEXT NOT NULL,
    scheduled_at INTEGER NOT NULL, captured_at INTEGER NOT NULL,
    from_event_sequence INTEGER NOT NULL, through_event_sequence INTEGER NOT NULL,
    skipped_windows INTEGER NOT NULL CHECK(skipped_windows>=0),
    snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
    CHECK(through_event_sequence>=from_event_sequence),
    UNIQUE(owner_id,project_id,scheduled_at),
    FOREIGN KEY(owner_id,project_id) REFERENCES projects(owner_id,id)
  ) STRICT;
  CREATE INDEX project_briefs_by_owner ON project_briefs(owner_id,sequence);
  CREATE INDEX project_briefs_latest ON project_briefs(owner_id,project_id,sequence DESC);
  CREATE TRIGGER project_brief_immutable BEFORE UPDATE ON project_briefs
    BEGIN SELECT RAISE(ABORT, 'project brief is immutable'); END;
  CREATE TRIGGER project_brief_retained BEFORE DELETE ON project_briefs
    BEGIN SELECT RAISE(ABORT, 'project brief is immutable'); END;
  `,
  `
  ALTER TABLE dispatches ADD COLUMN dsh_session_id TEXT;
  DROP INDEX task_active_goal_version;
  CREATE UNIQUE INDEX task_active_goal_version ON tasks(owner_id, project_id, goal_id, goal_version)
    WHERE state!='cancelled' AND json_extract(criteria, '$.kind') IN ('fixtureValue','dshText')
      AND json_extract(criteria, '$.commitmentId') IS NULL;
  `,
  `
  ALTER TABLE dispatches ADD COLUMN stop_requested_at INTEGER;
  `,
  `
  ALTER TABLE wakeups ADD COLUMN claim_due_at INTEGER;
  ALTER TABLE wakeups ADD COLUMN claim_reasons TEXT;
  ALTER TABLE wakeups ADD COLUMN claim_generation INTEGER;
  UPDATE wakeups SET (claim_due_at,claim_reasons,claim_generation)=(
    SELECT json_extract(e.payload,'$.dueAt'),json_extract(e.payload,'$.reasons'),json_extract(e.payload,'$.generation')
    FROM outbox e WHERE e.owner_id=wakeups.owner_id AND e.project_id=wakeups.project_id
      AND e.type='planning.claimed' AND e.correlation_id=wakeups.claim_token ORDER BY e.sequence DESC LIMIT 1
  ) WHERE claim_token IS NOT NULL;
  `,
  `
  CREATE TABLE employees_next (
    owner_id TEXT NOT NULL, id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
    is_default INTEGER NOT NULL CHECK(is_default IN (0,1)),
    PRIMARY KEY(owner_id,id)
  ) STRICT;
  INSERT INTO employees_next SELECT owner_id,id,created_at,1 FROM employees;
  DROP TABLE employees;
  ALTER TABLE employees_next RENAME TO employees;
  CREATE UNIQUE INDEX employee_default_by_owner ON employees(owner_id) WHERE is_default=1;

  CREATE TABLE responsibility_transfers (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, id TEXT NOT NULL,
    from_employee_id TEXT NOT NULL, target_employee_id TEXT NOT NULL, generation INTEGER NOT NULL,
    acceptance_digest TEXT NOT NULL UNIQUE, started_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','accepted','cancelled')), resolved_at INTEGER,
    PRIMARY KEY(owner_id,id),
    FOREIGN KEY(owner_id,project_id) REFERENCES responsibilities(owner_id,project_id),
    FOREIGN KEY(owner_id,from_employee_id) REFERENCES employees(owner_id,id)
  ) STRICT;
  CREATE UNIQUE INDEX responsibility_transfer_pending ON responsibility_transfers(owner_id,project_id) WHERE state='pending';
  `,
  `
  CREATE TABLE owner_attention_policies (
    owner_id TEXT PRIMARY KEY, interval_ms INTEGER NOT NULL CHECK(interval_ms>0), time_zone TEXT NOT NULL,
    quiet_start INTEGER, quiet_end INTEGER, daily_limit INTEGER NOT NULL CHECK(daily_limit>=0),
    max_decisions INTEGER NOT NULL CHECK(max_decisions>0), next_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX owner_attention_due ON owner_attention_policies(next_at);

  CREATE TABLE owner_attention_digests (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, owner_id TEXT NOT NULL, created_at INTEGER NOT NULL,
    local_day TEXT NOT NULL, snapshot TEXT NOT NULL CHECK(json_valid(snapshot))
  ) STRICT;
  CREATE INDEX owner_attention_history ON owner_attention_digests(owner_id,sequence);
  CREATE INDEX owner_attention_daily ON owner_attention_digests(owner_id,created_at);

  CREATE TABLE owner_attention_seen (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, publication_id TEXT NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY(owner_id,project_id,publication_id,digest),
    FOREIGN KEY(owner_id,project_id,publication_id) REFERENCES publications(owner_id,project_id,id)
  ) STRICT;
  `,
  `
  CREATE TABLE project_memories (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, owner_id TEXT NOT NULL, project_id TEXT NOT NULL, id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('fact','hypothesis')), body TEXT,
    observed_at INTEGER NOT NULL, valid_until INTEGER NOT NULL CHECK(valid_until>observed_at),
    evidence_digest TEXT NOT NULL, supersedes_id TEXT, recorded_at INTEGER NOT NULL, withdrawn_at INTEGER,
    UNIQUE(owner_id,project_id,id),
    UNIQUE(owner_id,project_id,supersedes_id),
    CHECK((withdrawn_at IS NULL AND body IS NOT NULL) OR (withdrawn_at IS NOT NULL AND body IS NULL)),
    FOREIGN KEY(owner_id,project_id) REFERENCES projects(owner_id,id),
    FOREIGN KEY(owner_id,project_id,supersedes_id) REFERENCES project_memories(owner_id,project_id,id)
  ) STRICT;
  CREATE INDEX project_memory_owner_cursor ON project_memories(owner_id,sequence);
  CREATE INDEX project_memory_planning ON project_memories(owner_id,project_id,sequence DESC);

  CREATE TABLE plan_memory_refs (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, plan_id TEXT NOT NULL, memory_id TEXT NOT NULL,
    PRIMARY KEY(owner_id,project_id,plan_id,memory_id),
    FOREIGN KEY(owner_id,project_id,plan_id) REFERENCES plans(owner_id,project_id,id),
    FOREIGN KEY(owner_id,project_id,memory_id) REFERENCES project_memories(owner_id,project_id,id)
  ) STRICT;
  `,
  `
  CREATE TABLE project_experiences (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, memory_id TEXT NOT NULL, source_outcome_id TEXT NOT NULL,
    review_evaluation_id TEXT, verdict TEXT CHECK(verdict IN ('validated','rejected')),
    countercheck_digest TEXT, reviewed_at INTEGER,
    PRIMARY KEY(owner_id,project_id,memory_id),
    CHECK((verdict IS NULL AND review_evaluation_id IS NULL AND countercheck_digest IS NULL AND reviewed_at IS NULL)
      OR (verdict IS NOT NULL AND review_evaluation_id IS NOT NULL AND countercheck_digest IS NOT NULL AND reviewed_at IS NOT NULL)),
    FOREIGN KEY(owner_id,project_id,memory_id) REFERENCES project_memories(owner_id,project_id,id),
    FOREIGN KEY(owner_id,project_id,source_outcome_id) REFERENCES outcomes(owner_id,project_id,id),
    FOREIGN KEY(owner_id,project_id,review_evaluation_id) REFERENCES evaluations(owner_id,project_id,id)
  ) STRICT;
  `,
  `
  CREATE TABLE portfolio_budget_accounts (
    owner_id TEXT PRIMARY KEY, limit_units INTEGER NOT NULL CHECK(limit_units>=0)
  ) STRICT;
  `,
  `
  CREATE TABLE planning_failures (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL,
    failures INTEGER NOT NULL CHECK(failures BETWEEN 1 AND 3),
    reason TEXT NOT NULL CHECK(reason IN ('planning_error', 'invalid_plan')),
    retry_at INTEGER,
    CHECK((failures=3 AND retry_at IS NULL) OR (failures<3 AND retry_at IS NOT NULL)),
    PRIMARY KEY(owner_id, project_id),
    FOREIGN KEY(owner_id, project_id) REFERENCES projects(owner_id, id)
  ) STRICT;
  `,
  `
  CREATE TABLE local_node_grants (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL,
    max_slots INTEGER NOT NULL CHECK(max_slots BETWEEN 1 AND 16),
    expires_at INTEGER NOT NULL CHECK(expires_at>=0),
    revoked_at INTEGER,
    version INTEGER NOT NULL CHECK(version>0),
    PRIMARY KEY(owner_id, project_id),
    FOREIGN KEY(owner_id, project_id) REFERENCES projects(owner_id, id)
  ) STRICT;
  ALTER TABLE local_placements ADD COLUMN grant_version INTEGER CHECK(grant_version>0);
  CREATE INDEX project_placement_capacity ON local_placements(node_id,owner_id,project_id,state);
  `,
  `
  CREATE TABLE github_release_sources (
    owner_id TEXT NOT NULL, source_id TEXT NOT NULL, project_id TEXT NOT NULL, repository TEXT NOT NULL,
    interval_ms INTEGER NOT NULL CHECK(interval_ms>=300000), next_poll_at INTEGER NOT NULL,
    claim_token TEXT, claim_expires_at INTEGER,
    etag TEXT, baseline_pending INTEGER NOT NULL DEFAULT 1 CHECK(baseline_pending IN (0,1)),
    health TEXT NOT NULL DEFAULT 'waiting' CHECK(health IN ('waiting','healthy','gap','unavailable','rate_limited','revoked')),
    last_checked_at INTEGER, rate_limited_until INTEGER,
    CHECK((claim_token IS NULL)=(claim_expires_at IS NULL)),
    PRIMARY KEY(owner_id,source_id),
    FOREIGN KEY(owner_id,source_id) REFERENCES fixture_sources(owner_id,id),
    FOREIGN KEY(owner_id,project_id) REFERENCES projects(owner_id,id)
  ) STRICT;
  `,
  `
  CREATE TABLE commitment_dispositions (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, commitment_id TEXT NOT NULL,
    disposition TEXT NOT NULL CHECK(disposition IN ('waived','cancelled')),
    reason TEXT NOT NULL CHECK(length(trim(reason))>0), decided_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,project_id,commitment_id),
    FOREIGN KEY(owner_id,project_id,commitment_id) REFERENCES commitments(owner_id,project_id,id)
  ) STRICT;

  CREATE VIEW open_commitments AS SELECT c.* FROM commitments c WHERE c.evaluation_id IS NULL AND NOT EXISTS (
    SELECT 1 FROM commitment_dispositions d WHERE d.owner_id=c.owner_id AND d.project_id=c.project_id AND d.commitment_id=c.id
  );

  CREATE VIEW commitment_task_bindings AS
    SELECT owner_id,project_id,commitment_id,task_id FROM commitment_windows WHERE task_id IS NOT NULL
    UNION ALL SELECT owner_id,project_id,commitment_id,task_id FROM measurement_specs WHERE task_id IS NOT NULL
    UNION ALL SELECT c.owner_id,c.project_id,c.id,t.id FROM commitments c JOIN tasks t
      ON t.owner_id=c.owner_id AND t.project_id=c.project_id AND t.goal_id=c.goal_id AND t.goal_version=c.goal_version
    WHERE json_extract(t.criteria,'$.kind') IN ('fixtureValue','dshText') AND json_extract(t.criteria,'$.commitmentId') IS NULL
      AND NOT EXISTS (SELECT 1 FROM commitment_windows w WHERE w.owner_id=c.owner_id AND w.project_id=c.project_id AND w.commitment_id=c.id)
      AND NOT EXISTS (SELECT 1 FROM measurement_specs m WHERE m.owner_id=c.owner_id AND m.project_id=c.project_id AND m.commitment_id=c.id);

  CREATE TRIGGER commitment_disposition_requires_open BEFORE INSERT ON commitment_dispositions
  WHEN NOT EXISTS (SELECT 1 FROM open_commitments c
    WHERE c.owner_id=NEW.owner_id AND c.project_id=NEW.project_id AND c.id=NEW.commitment_id)
  BEGIN SELECT RAISE(ABORT, 'commitment is already terminal'); END;
  CREATE TRIGGER commitment_disposition_immutable BEFORE UPDATE ON commitment_dispositions
  BEGIN SELECT RAISE(ABORT, 'commitment disposition is immutable'); END;
  CREATE TRIGGER commitment_disposition_retained BEFORE DELETE ON commitment_dispositions
  BEGIN SELECT RAISE(ABORT, 'commitment disposition is immutable'); END;
  CREATE TRIGGER commitment_evaluation_terminal BEFORE UPDATE OF evaluation_id ON commitments
  WHEN OLD.evaluation_id IS NOT NEW.evaluation_id AND (OLD.evaluation_id IS NOT NULL OR EXISTS (
    SELECT 1 FROM commitment_dispositions d WHERE d.owner_id=OLD.owner_id AND d.project_id=OLD.project_id AND d.commitment_id=OLD.id
  )) BEGIN SELECT RAISE(ABORT, 'commitment is already terminal'); END;
  `,
  `
  CREATE TABLE local_planner_grants (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, model TEXT NOT NULL,
    max_calls_per_day INTEGER NOT NULL CHECK(max_calls_per_day BETWEEN 1 AND 1000),
    expires_at INTEGER NOT NULL, revoked_at INTEGER, version INTEGER NOT NULL CHECK(version>0),
    PRIMARY KEY(owner_id,project_id), FOREIGN KEY(owner_id,project_id) REFERENCES projects(owner_id,id)
  ) STRICT;
  CREATE TABLE local_planner_calls (
    claim_token TEXT PRIMARY KEY, owner_id TEXT NOT NULL, project_id TEXT NOT NULL,
    model TEXT NOT NULL, grant_version INTEGER NOT NULL CHECK(grant_version>0), started_at INTEGER NOT NULL,
    FOREIGN KEY(owner_id,project_id) REFERENCES local_planner_grants(owner_id,project_id)
  ) STRICT;
  CREATE INDEX local_planner_calls_window ON local_planner_calls(owner_id,project_id,started_at);
  `,
  `
  CREATE TABLE finance_receipts (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, source_id TEXT NOT NULL, receipt_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision>0),
    currency TEXT NOT NULL CHECK(currency GLOB '[A-Z][A-Z][A-Z]'),
    kind TEXT NOT NULL CHECK(kind IN ('income','direct_cost','income_refund','cost_refund')),
    amount_minor INTEGER CHECK(amount_minor BETWEEN 0 AND 9007199254740991),
    occurred_at INTEGER NOT NULL CHECK(occurred_at>=0), recorded_at INTEGER NOT NULL CHECK(recorded_at>=occurred_at),
    evidence_digest TEXT NOT NULL, request_digest TEXT NOT NULL,
    UNIQUE(owner_id,source_id,receipt_id,revision), FOREIGN KEY(owner_id,project_id) REFERENCES projects(owner_id,id)
  ) STRICT;
  CREATE INDEX finance_project_receipts ON finance_receipts(owner_id,project_id,sequence);
  CREATE TRIGGER finance_receipts_revision_guard BEFORE INSERT ON finance_receipts
  WHEN NEW.revision>1 AND NOT EXISTS (SELECT 1 FROM finance_receipts prior
    WHERE prior.owner_id=NEW.owner_id AND prior.source_id=NEW.source_id AND prior.receipt_id=NEW.receipt_id
      AND prior.revision=NEW.revision-1 AND prior.project_id=NEW.project_id AND prior.currency=NEW.currency
      AND prior.kind=NEW.kind AND prior.occurred_at=NEW.occurred_at)
  BEGIN SELECT RAISE(ABORT, 'finance receipt requires a matching previous revision'); END;
  CREATE TRIGGER finance_receipts_immutable BEFORE UPDATE ON finance_receipts
  BEGIN SELECT RAISE(ABORT, 'finance receipt revisions are immutable'); END;
  CREATE TRIGGER finance_receipts_retained BEFORE DELETE ON finance_receipts
  BEGIN SELECT RAISE(ABORT, 'finance receipt revisions are immutable'); END;
  `,
  `
  ALTER TABLE finance_receipts ADD COLUMN allocation_mode TEXT NOT NULL DEFAULT 'direct'
    CHECK(allocation_mode IN ('direct','shared') AND (allocation_mode='direct' OR kind='direct_cost'));
  ALTER TABLE finance_receipts ADD COLUMN allocation_count INTEGER NOT NULL DEFAULT 0
    CHECK(allocation_count BETWEEN 0 AND 100 AND (allocation_count=0 OR allocation_mode='shared'));
  CREATE TABLE finance_allocations (
    finance_sequence INTEGER NOT NULL REFERENCES finance_receipts(sequence),
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, amount_minor INTEGER NOT NULL CHECK(amount_minor>0),
    PRIMARY KEY(finance_sequence,project_id), FOREIGN KEY(owner_id,project_id) REFERENCES projects(owner_id,id)
  ) STRICT;
  CREATE INDEX finance_allocations_by_project ON finance_allocations(owner_id,project_id,finance_sequence);
  CREATE TRIGGER finance_receipts_mode_guard BEFORE INSERT ON finance_receipts
  WHEN NEW.revision>1 AND EXISTS (SELECT 1 FROM finance_receipts prior WHERE prior.owner_id=NEW.owner_id
    AND prior.source_id=NEW.source_id AND prior.receipt_id=NEW.receipt_id AND prior.revision=NEW.revision-1
    AND prior.allocation_mode<>NEW.allocation_mode)
  BEGIN SELECT RAISE(ABORT, 'finance receipt allocation mode is immutable'); END;
  CREATE TRIGGER finance_allocations_guard BEFORE INSERT ON finance_allocations
  WHEN NOT EXISTS (SELECT 1 FROM finance_receipts r WHERE r.sequence=NEW.finance_sequence AND r.owner_id=NEW.owner_id
    AND r.allocation_mode='shared' AND EXISTS (SELECT count(*) FROM finance_allocations a WHERE a.finance_sequence=r.sequence
      HAVING count(*)<r.allocation_count AND coalesce(sum(a.amount_minor),0)<=r.amount_minor-NEW.amount_minor))
  BEGIN SELECT RAISE(ABORT, 'finance allocation exceeds its authorized receipt'); END;
  CREATE TRIGGER finance_allocations_immutable BEFORE UPDATE ON finance_allocations
  BEGIN SELECT RAISE(ABORT, 'finance allocations are immutable'); END;
  CREATE TRIGGER finance_allocations_retained BEFORE DELETE ON finance_allocations
  BEGIN SELECT RAISE(ABORT, 'finance allocations are immutable'); END;
  CREATE VIEW current_finance_receipts AS SELECT r.* FROM finance_receipts r WHERE NOT EXISTS (
    SELECT 1 FROM finance_receipts newer WHERE newer.owner_id=r.owner_id AND newer.source_id=r.source_id
      AND newer.receipt_id=r.receipt_id AND newer.revision>r.revision
  );
  `,
  `
  CREATE TABLE fixture_experiments (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, id TEXT NOT NULL,
    goal_id TEXT NOT NULL, goal_version INTEGER NOT NULL, charter_revision INTEGER NOT NULL,
    hypothesis TEXT NOT NULL, evidence_digest TEXT NOT NULL, design_digest TEXT NOT NULL,
    ends_at INTEGER NOT NULL, max_publications INTEGER NOT NULL CHECK(max_publications BETWEEN 1 AND 100),
    window_ms INTEGER NOT NULL CHECK(window_ms>0), stop_on_unknown INTEGER NOT NULL CHECK(stop_on_unknown IN (0,1)),
    authorized_at INTEGER NOT NULL CHECK(authorized_at<ends_at), stopped_at INTEGER, stop_reason TEXT, stop_evidence TEXT,
    CHECK((stopped_at IS NULL AND stop_reason IS NULL AND stop_evidence IS NULL) OR
      (stopped_at IS NOT NULL AND stop_reason IS NOT NULL)),
    CHECK(stop_evidence IS NULL OR json_valid(stop_evidence)),
    PRIMARY KEY(owner_id,project_id,id), FOREIGN KEY(owner_id,project_id,goal_id) REFERENCES goals(owner_id,project_id,id)
  ) STRICT;
  CREATE INDEX fixture_experiments_due ON fixture_experiments(ends_at) WHERE stopped_at IS NULL;
  CREATE TRIGGER fixture_experiment_design_frozen BEFORE UPDATE OF owner_id,project_id,id,goal_id,goal_version,charter_revision,
    hypothesis,evidence_digest,design_digest,ends_at,max_publications,window_ms,stop_on_unknown,authorized_at ON fixture_experiments
  BEGIN SELECT RAISE(ABORT, 'experiment design is immutable'); END;
  CREATE TRIGGER fixture_experiment_stopped_terminal BEFORE UPDATE ON fixture_experiments WHEN OLD.stopped_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'experiment is stopped'); END;

  CREATE TABLE fixture_experiment_publications (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, publication_id TEXT NOT NULL, experiment_id TEXT NOT NULL,
    PRIMARY KEY(owner_id,project_id,publication_id),
    FOREIGN KEY(owner_id,project_id,publication_id) REFERENCES publications(owner_id,project_id,id),
    FOREIGN KEY(owner_id,project_id,experiment_id) REFERENCES fixture_experiments(owner_id,project_id,id)
  ) STRICT;
  CREATE INDEX fixture_experiment_actions ON fixture_experiment_publications(owner_id,project_id,experiment_id);
  CREATE TRIGGER fixture_experiment_publication_immutable BEFORE UPDATE ON fixture_experiment_publications
  BEGIN SELECT RAISE(ABORT, 'experiment publication binding is immutable'); END;
  CREATE TRIGGER fixture_experiment_publication_retained BEFORE DELETE ON fixture_experiment_publications
  BEGIN SELECT RAISE(ABORT, 'experiment publication binding is immutable'); END;
  `,
  `
  CREATE TABLE managed_local_services (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, id TEXT NOT NULL, goal_id TEXT NOT NULL, current_deployment_id TEXT,
    PRIMARY KEY(owner_id,project_id,id), FOREIGN KEY(owner_id,project_id,goal_id) REFERENCES goals(owner_id,project_id,id),
    FOREIGN KEY(owner_id,project_id,id,current_deployment_id) REFERENCES local_deployments(owner_id,project_id,service_id,id)
  ) STRICT;
  CREATE TABLE local_releases (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, service_id TEXT NOT NULL, id TEXT NOT NULL,
    content TEXT NOT NULL,digest TEXT NOT NULL,
    PRIMARY KEY(owner_id,project_id,service_id,id),
    FOREIGN KEY(owner_id,project_id,service_id) REFERENCES managed_local_services(owner_id,project_id,id)
  ) STRICT;
  CREATE TRIGGER local_release_immutable BEFORE UPDATE ON local_releases
  BEGIN SELECT RAISE(ABORT, 'local release is immutable'); END;
  CREATE TABLE local_deployments (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, id TEXT NOT NULL, service_id TEXT NOT NULL, release_id TEXT NOT NULL,
    previous_deployment_id TEXT, rollback_of TEXT, digest TEXT NOT NULL, expires_at INTEGER NOT NULL,
    goal_version INTEGER NOT NULL,charter_revision INTEGER NOT NULL,task_id TEXT UNIQUE,evaluation_id TEXT UNIQUE,
    PRIMARY KEY(owner_id,project_id,id), UNIQUE(owner_id,project_id,service_id,id),
    FOREIGN KEY(owner_id,project_id,service_id,release_id) REFERENCES local_releases(owner_id,project_id,service_id,id),
    FOREIGN KEY(owner_id,project_id,service_id,previous_deployment_id) REFERENCES local_deployments(owner_id,project_id,service_id,id),
    FOREIGN KEY(owner_id,project_id,service_id,rollback_of) REFERENCES local_deployments(owner_id,project_id,service_id,id),
    FOREIGN KEY(owner_id,project_id,task_id) REFERENCES tasks(owner_id,project_id,id),
    FOREIGN KEY(owner_id,project_id,evaluation_id) REFERENCES evaluations(owner_id,project_id,id)
  ) STRICT;
  CREATE INDEX local_deployments_by_service ON local_deployments(owner_id,project_id,service_id);
  CREATE TRIGGER current_local_deployment_requires_evidence BEFORE UPDATE OF current_deployment_id ON managed_local_services
  WHEN NOT EXISTS (SELECT 1 FROM local_deployments x JOIN evaluations e ON e.id=x.evaluation_id AND e.owner_id=x.owner_id
    AND e.project_id=x.project_id AND e.task_id=x.task_id AND e.verdict='accepted'
    WHERE x.owner_id=NEW.owner_id AND x.project_id=NEW.project_id AND x.service_id=NEW.id AND x.id=NEW.current_deployment_id
      AND x.previous_deployment_id IS OLD.current_deployment_id)
  BEGIN SELECT RAISE(ABORT, 'local service requires verified deployment evidence for its current base'); END;
  CREATE TABLE local_deployment_checks (
    dispatch_id TEXT PRIMARY KEY REFERENCES dispatches(id), pending INTEGER NOT NULL CHECK(pending IN(0,1)), evidence_hash TEXT
  ) STRICT;

  DROP TRIGGER IF EXISTS dispatch_state_guard;
  CREATE TRIGGER dispatch_state_guard BEFORE UPDATE OF state ON dispatches
  WHEN OLD.state<>NEW.state AND NOT (
    (OLD.state='queued' AND NEW.state IN ('claimed','cancelled'))
    OR (OLD.state='claimed' AND NEW.state IN ('queued','running','cancelled'))
    OR (OLD.state='running' AND NEW.state IN ('succeeded','failed','cancelled','unknown'))
    OR (OLD.state='unknown' AND NEW.state='succeeded' AND (
      EXISTS (SELECT 1 FROM fixture_publication_reconciliation WHERE dispatch_id=OLD.id AND evidence_hash IS NOT NULL)
      OR EXISTS (SELECT 1 FROM local_deployment_checks WHERE dispatch_id=OLD.id AND evidence_hash IS NOT NULL)))
  ) BEGIN SELECT RAISE(ABORT, 'invalid dispatch transition'); END;
  DROP TRIGGER IF EXISTS task_state_guard;
  CREATE TRIGGER task_state_guard BEFORE UPDATE OF state ON tasks
  WHEN OLD.state<>NEW.state AND NOT (
    (OLD.state='queued' AND NEW.state IN ('running','cancelled'))
    OR (OLD.state='running' AND NEW.state IN ('verifying','failed','cancelled','unknown'))
    OR (OLD.state='verifying' AND NEW.state IN ('accepted','failed'))
    OR (OLD.state='verifying' AND NEW.state='unknown' AND EXISTS (SELECT 1 FROM dispatches d WHERE d.task_id=OLD.id
      AND d.state='succeeded' AND (EXISTS (SELECT 1 FROM fixture_publication_reconciliation q WHERE q.dispatch_id=d.id AND q.evidence_hash IS NULL)
      OR EXISTS (SELECT 1 FROM local_deployment_checks q WHERE q.dispatch_id=d.id AND q.evidence_hash IS NULL))))
    OR (OLD.state='unknown' AND NEW.state='verifying' AND EXISTS (SELECT 1 FROM dispatches d WHERE d.task_id=OLD.id
      AND d.state='succeeded' AND (EXISTS (SELECT 1 FROM fixture_publication_reconciliation q WHERE q.dispatch_id=d.id AND q.evidence_hash IS NOT NULL)
      OR EXISTS (SELECT 1 FROM local_deployment_checks q WHERE q.dispatch_id=d.id AND q.evidence_hash IS NOT NULL))))
  ) BEGIN SELECT RAISE(ABORT, 'invalid task transition'); END;
  `,
  `
  ALTER TABLE managed_local_services ADD COLUMN health_probe_port INTEGER CHECK(health_probe_port BETWEEN 1 AND 65535);
  ALTER TABLE local_deployments ADD COLUMN health_evidence_digest TEXT;
  CREATE TRIGGER local_service_probe_immutable BEFORE UPDATE OF health_probe_port ON managed_local_services
  BEGIN SELECT RAISE(ABORT, 'local service health probe is immutable'); END;
  CREATE TRIGGER managed_local_service_requires_health BEFORE UPDATE OF current_deployment_id ON managed_local_services
  WHEN NEW.health_probe_port IS NOT NULL AND NOT EXISTS (SELECT 1 FROM local_deployments d
    WHERE d.owner_id=NEW.owner_id AND d.project_id=NEW.project_id AND d.service_id=NEW.id AND d.id=NEW.current_deployment_id
      AND length(d.health_evidence_digest)=64 AND d.health_evidence_digest NOT GLOB '*[^a-f0-9]*')
  BEGIN SELECT RAISE(ABORT, 'local service requires process health evidence'); END;
  `,
  `
  CREATE TABLE work_requests (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id TEXT NOT NULL,project_id TEXT NOT NULL,id TEXT NOT NULL,goal_id TEXT NOT NULL,goal_version INTEGER NOT NULL,
    charter_revision INTEGER NOT NULL,responsibility_generation INTEGER NOT NULL,from_role TEXT NOT NULL,to_role TEXT NOT NULL CHECK(from_role<>to_role),
    deliverable TEXT NOT NULL,expected TEXT NOT NULL,evidence_digest TEXT NOT NULL,acceptance_digest TEXT NOT NULL,
    deadline INTEGER NOT NULL,max_units INTEGER NOT NULL CHECK(max_units>0),depth INTEGER NOT NULL CHECK(depth BETWEEN 1 AND 3),
    created_at INTEGER NOT NULL CHECK(created_at<deadline),response TEXT CHECK(response IN ('accepted','rejected')),responded_at INTEGER,
    task_id TEXT UNIQUE,evaluation_id TEXT UNIQUE,cancelled_at INTEGER,cancel_reason TEXT,expired_at INTEGER,
    CHECK((response IS NULL)=(responded_at IS NULL)),CHECK((cancelled_at IS NULL)=(cancel_reason IS NULL)),
    CHECK(task_id IS NULL OR (response IS NOT NULL AND response='accepted')),CHECK(evaluation_id IS NULL OR task_id IS NOT NULL),
    UNIQUE(owner_id,id),UNIQUE(owner_id,acceptance_digest),UNIQUE(owner_id,project_id,id),
    FOREIGN KEY(owner_id,project_id,goal_id) REFERENCES goals(owner_id,project_id,id),
    FOREIGN KEY(owner_id,project_id,task_id) REFERENCES tasks(owner_id,project_id,id),
    FOREIGN KEY(owner_id,project_id,evaluation_id) REFERENCES evaluations(owner_id,project_id,id)
  ) STRICT;
  CREATE INDEX work_requests_schedulable ON work_requests(deadline,sequence) WHERE response='accepted' AND task_id IS NULL AND cancelled_at IS NULL;
  CREATE TABLE work_request_dependencies (
    owner_id TEXT NOT NULL,project_id TEXT NOT NULL,request_id TEXT NOT NULL,dependency_id TEXT NOT NULL,
    PRIMARY KEY(owner_id,project_id,request_id,dependency_id),
    FOREIGN KEY(owner_id,project_id,request_id) REFERENCES work_requests(owner_id,project_id,id),
    FOREIGN KEY(owner_id,project_id,dependency_id) REFERENCES work_requests(owner_id,project_id,id)
  ) STRICT;
  CREATE TRIGGER work_request_dependencies_acyclic BEFORE INSERT ON work_request_dependencies
  WHEN NOT EXISTS (SELECT 1 FROM work_requests w JOIN work_requests p ON p.owner_id=w.owner_id AND p.project_id=w.project_id
    WHERE w.owner_id=NEW.owner_id AND w.project_id=NEW.project_id AND w.id=NEW.request_id AND p.id=NEW.dependency_id
      AND p.sequence<w.sequence AND p.depth<w.depth AND w.response IS NULL AND w.cancelled_at IS NULL)
  BEGIN SELECT RAISE(ABORT, 'work request dependency must be an earlier assignment of lower depth'); END;
  CREATE TRIGGER work_request_dependencies_immutable BEFORE UPDATE ON work_request_dependencies
  BEGIN SELECT RAISE(ABORT, 'work request dependencies are immutable'); END;
  CREATE TRIGGER work_request_dependencies_retained BEFORE DELETE ON work_request_dependencies
  BEGIN SELECT RAISE(ABORT, 'work request dependencies are immutable'); END;
  CREATE TRIGGER work_request_design_immutable BEFORE UPDATE OF sequence,owner_id,project_id,id,goal_id,goal_version,charter_revision,
    responsibility_generation,from_role,to_role,deliverable,expected,evidence_digest,acceptance_digest,deadline,max_units,depth,created_at ON work_requests
  BEGIN SELECT RAISE(ABORT, 'work request design is immutable'); END;
  CREATE TRIGGER work_request_response_immutable BEFORE UPDATE OF response,responded_at ON work_requests WHEN OLD.response IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'work request response is immutable'); END;
  CREATE TRIGGER work_request_requires_verified_delivery BEFORE UPDATE OF evaluation_id ON work_requests
  WHEN OLD.evaluation_id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM evaluations e WHERE e.id=NEW.evaluation_id
    AND e.owner_id=NEW.owner_id AND e.project_id=NEW.project_id AND e.task_id=NEW.task_id AND e.verdict='accepted'
    AND e.recorded_at<NEW.deadline AND NEW.cancelled_at IS NULL)
  BEGIN SELECT RAISE(ABORT, 'work request requires verified delivery before its deadline'); END;
  `,
  `
  ALTER TABLE work_requests ADD COLUMN dsh_prompt TEXT;
  CREATE TRIGGER work_request_dsh_prompt_immutable BEFORE UPDATE OF dsh_prompt ON work_requests
  BEGIN SELECT RAISE(ABORT, 'work request adapter prompt is immutable'); END;
  CREATE TABLE dsh_work_request_mandates (
    owner_id TEXT NOT NULL,project_id TEXT NOT NULL,request_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,revoked_at INTEGER,version INTEGER NOT NULL CHECK(version>0),
    PRIMARY KEY(owner_id,project_id,request_id),FOREIGN KEY(owner_id,project_id,request_id) REFERENCES work_requests(owner_id,project_id,id)
  ) STRICT;
  DROP INDEX task_active_goal_version;
  CREATE UNIQUE INDEX task_active_goal_version ON tasks(owner_id,project_id,goal_id,goal_version)
    WHERE state!='cancelled' AND json_extract(criteria,'$.kind') IN ('fixtureValue','dshText')
      AND json_extract(criteria,'$.commitmentId') IS NULL AND json_extract(criteria,'$.workRequestId') IS NULL;
  DROP VIEW commitment_task_bindings;
  CREATE VIEW commitment_task_bindings AS
    SELECT owner_id,project_id,commitment_id,task_id FROM commitment_windows WHERE task_id IS NOT NULL
    UNION ALL SELECT owner_id,project_id,commitment_id,task_id FROM measurement_specs WHERE task_id IS NOT NULL
    UNION ALL SELECT c.owner_id,c.project_id,c.id,t.id FROM commitments c JOIN tasks t
      ON t.owner_id=c.owner_id AND t.project_id=c.project_id AND t.goal_id=c.goal_id AND t.goal_version=c.goal_version
    WHERE json_extract(t.criteria,'$.kind') IN ('fixtureValue','dshText') AND json_extract(t.criteria,'$.commitmentId') IS NULL
      AND json_extract(t.criteria,'$.workRequestId') IS NULL
      AND NOT EXISTS (SELECT 1 FROM commitment_windows w WHERE w.owner_id=c.owner_id AND w.project_id=c.project_id AND w.commitment_id=c.id)
      AND NOT EXISTS (SELECT 1 FROM measurement_specs m WHERE m.owner_id=c.owner_id AND m.project_id=c.project_id AND m.commitment_id=c.id);
  `,
  `
  CREATE TABLE customer_feedback (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, owner_id TEXT NOT NULL,project_id TEXT NOT NULL,id TEXT NOT NULL,
    source_id TEXT NOT NULL,external_ref_digest TEXT NOT NULL,evidence_digest TEXT NOT NULL,receipt_digest TEXT NOT NULL,
    topic TEXT NOT NULL CHECK(topic IN ('bug','feature_request','question','complaint','refund','external_commitment')),
    summary TEXT NOT NULL,observed_at INTEGER NOT NULL,captured_at INTEGER NOT NULL CHECK(captured_at>=observed_at),
    UNIQUE(owner_id,project_id,id),UNIQUE(owner_id,source_id,external_ref_digest),
    FOREIGN KEY(owner_id,project_id) REFERENCES projects(owner_id,id)
  ) STRICT;
  CREATE INDEX customer_feedback_owner_cursor ON customer_feedback(owner_id,sequence);
  CREATE TABLE customer_feedback_reviews (
    owner_id TEXT NOT NULL,project_id TEXT NOT NULL,feedback_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision>0),disposition TEXT NOT NULL CHECK(disposition IN ('candidate','parked','dismissed')),
    reason TEXT NOT NULL,reviewed_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,project_id,feedback_id,revision),
    FOREIGN KEY(owner_id,project_id,feedback_id) REFERENCES customer_feedback(owner_id,project_id,id)
  ) STRICT;
  CREATE TRIGGER customer_feedback_immutable BEFORE UPDATE ON customer_feedback
  BEGIN SELECT RAISE(ABORT, 'feedback receipt is immutable'); END;
  CREATE TRIGGER customer_feedback_retained BEFORE DELETE ON customer_feedback
  BEGIN SELECT RAISE(ABORT, 'feedback receipt is immutable'); END;
  CREATE TRIGGER customer_feedback_review_immutable BEFORE UPDATE ON customer_feedback_reviews
  BEGIN SELECT RAISE(ABORT, 'feedback review is immutable'); END;
  CREATE TRIGGER customer_feedback_review_retained BEFORE DELETE ON customer_feedback_reviews
  BEGIN SELECT RAISE(ABORT, 'feedback review is immutable'); END;
  CREATE TRIGGER customer_feedback_review_guard BEFORE INSERT ON customer_feedback_reviews
  WHEN (NEW.revision>1 AND NOT EXISTS (SELECT 1 FROM customer_feedback_reviews r WHERE r.owner_id=NEW.owner_id AND r.project_id=NEW.project_id
    AND r.feedback_id=NEW.feedback_id AND r.revision=NEW.revision-1 AND r.disposition='parked'))
    OR (NEW.disposition='candidate' AND NOT EXISTS (SELECT 1 FROM customer_feedback f WHERE f.owner_id=NEW.owner_id
      AND f.project_id=NEW.project_id AND f.id=NEW.feedback_id AND f.topic IN ('bug','feature_request')))
  BEGIN SELECT RAISE(ABORT, 'feedback review is outside its allowed lifecycle'); END;
  `,
  `
  CREATE TABLE fixture_experiment_assessments (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,owner_id TEXT NOT NULL,project_id TEXT NOT NULL,experiment_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision>0),digest TEXT NOT NULL,recorded_at INTEGER NOT NULL,
    assessment TEXT NOT NULL CHECK(json_valid(assessment) AND json_extract(assessment,'$.conclusion') IS 'inconclusive'),
    UNIQUE(owner_id,project_id,experiment_id,revision),
    FOREIGN KEY(owner_id,project_id,experiment_id) REFERENCES fixture_experiments(owner_id,project_id,id)
  ) STRICT;
  CREATE INDEX fixture_experiment_assessment_owner_cursor ON fixture_experiment_assessments(owner_id,sequence);
  CREATE TRIGGER fixture_experiment_assessment_requires_stop BEFORE INSERT ON fixture_experiment_assessments
  WHEN NOT EXISTS (SELECT 1 FROM fixture_experiments e WHERE e.owner_id=NEW.owner_id AND e.project_id=NEW.project_id
    AND e.id=NEW.experiment_id AND e.stopped_at IS NOT NULL)
    OR NEW.revision<>1+(SELECT coalesce(max(revision),0) FROM fixture_experiment_assessments WHERE owner_id=NEW.owner_id
      AND project_id=NEW.project_id AND experiment_id=NEW.experiment_id)
  BEGIN SELECT RAISE(ABORT, 'assessment requires a stopped experiment and the next revision'); END;
  CREATE TRIGGER fixture_experiment_assessment_immutable BEFORE UPDATE ON fixture_experiment_assessments
  BEGIN SELECT RAISE(ABORT, 'experiment assessment is immutable'); END;
  CREATE TRIGGER fixture_experiment_assessment_retained BEFORE DELETE ON fixture_experiment_assessments
  BEGIN SELECT RAISE(ABORT, 'experiment assessment is immutable'); END;
  `,
  `
  CREATE TABLE owner_messages (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, owner_id TEXT NOT NULL,message_id TEXT NOT NULL,thread_id TEXT NOT NULL,
    receipt_digest TEXT NOT NULL, text_digest TEXT NOT NULL, project_candidates TEXT NOT NULL CHECK(json_valid(project_candidates)),
    attachment_digests TEXT NOT NULL CHECK(json_valid(attachment_digests)), created_at INTEGER NOT NULL,
    clarification_reason TEXT,proposal TEXT,proposal_digest TEXT,expires_at INTEGER,superseded_by TEXT,decision_id TEXT,confirmed_at INTEGER,
    UNIQUE(owner_id,message_id),FOREIGN KEY(decision_id) REFERENCES decisions(id),
    FOREIGN KEY(owner_id,superseded_by) REFERENCES owner_messages(owner_id,message_id),
    CHECK((proposal IS NULL AND proposal_digest IS NULL AND expires_at IS NULL AND clarification_reason IS NOT NULL)
      OR (proposal IS NOT NULL AND json_valid(proposal) AND proposal_digest IS NOT NULL AND expires_at>created_at AND clarification_reason IS NULL)),
    CHECK((decision_id IS NULL)=(confirmed_at IS NULL)),
    CHECK(decision_id IS NULL OR (proposal IS NOT NULL AND superseded_by IS NULL))
  ) STRICT;
  CREATE INDEX owner_messages_cursor ON owner_messages(owner_id,sequence);
  CREATE TRIGGER owner_message_evidence_immutable BEFORE UPDATE OF owner_id,message_id,thread_id,receipt_digest,text_digest,
    project_candidates,attachment_digests,created_at,clarification_reason,proposal,proposal_digest,expires_at ON owner_messages
  BEGIN SELECT RAISE(ABORT, 'owner message evidence is immutable'); END;
  CREATE TRIGGER owner_message_resolution_immutable BEFORE UPDATE ON owner_messages
  WHEN OLD.decision_id IS NOT NULL OR OLD.superseded_by IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'owner message resolution is immutable'); END;
  CREATE TRIGGER owner_message_confirmation_scoped BEFORE UPDATE OF decision_id ON owner_messages
  WHEN NOT EXISTS (SELECT 1 FROM decisions d WHERE d.id=NEW.decision_id AND d.actor_id=NEW.owner_id
    AND d.command_id=json_extract(NEW.proposal,'$.commandId') AND d.project_id=json_extract(NEW.proposal,'$.projectId')
    AND d.type=json_extract(NEW.proposal,'$.type'))
  BEGIN SELECT RAISE(ABORT, 'owner message requires its scoped command decision'); END;
  CREATE TRIGGER owner_message_retained BEFORE DELETE ON owner_messages
  BEGIN SELECT RAISE(ABORT, 'owner message evidence is immutable'); END;
  `,
  `
  CREATE TABLE local_planning_allowances (
    owner_id TEXT PRIMARY KEY, observed_at INTEGER NOT NULL,valid_until INTEGER NOT NULL CHECK(valid_until>observed_at),
    evidence_digest TEXT NOT NULL, version INTEGER NOT NULL CHECK(version>0),
    reading_state TEXT NOT NULL CHECK(reading_state IN ('known','unknown')),limit_calls INTEGER CHECK(limit_calls>=0),
    CHECK(reading_state='unknown' OR limit_calls IS NOT NULL)
  ) STRICT;
  ALTER TABLE local_planner_calls ADD COLUMN allowance_version INTEGER CHECK(allowance_version>0);
  CREATE INDEX local_planner_calls_owner_window ON local_planner_calls(owner_id,started_at);
  `,
  `
  CREATE TABLE publication_engagement (
    owner_id TEXT NOT NULL,project_id TEXT NOT NULL,commitment_id TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),
    cohort_id TEXT NOT NULL,observed_at INTEGER NOT NULL,evidence_digest TEXT NOT NULL,receipt_digest TEXT NOT NULL,
    reads INTEGER CHECK(reads>=0),impressions INTEGER CHECK(impressions>=0),clicks INTEGER CHECK(clicks>=0),
    CHECK(clicks IS NULL OR impressions IS NULL OR clicks<=impressions),
    PRIMARY KEY(owner_id,project_id,commitment_id,revision),
    FOREIGN KEY(owner_id,project_id,commitment_id) REFERENCES measurement_specs(owner_id,project_id,commitment_id)
  ) STRICT;
  CREATE TABLE publication_reach_reports (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,owner_id TEXT NOT NULL,project_id TEXT NOT NULL,commitment_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision>0),digest TEXT NOT NULL,recorded_at INTEGER NOT NULL,report TEXT NOT NULL CHECK(json_valid(report)),
    UNIQUE(owner_id,project_id,commitment_id,revision),
    FOREIGN KEY(owner_id,project_id,commitment_id) REFERENCES measurement_specs(owner_id,project_id,commitment_id)
  ) STRICT;
  CREATE INDEX publication_reach_report_cursor ON publication_reach_reports(owner_id,sequence);
  CREATE TRIGGER publication_engagement_revision_guard BEFORE INSERT ON publication_engagement
  WHEN NEW.revision<>1+(SELECT coalesce(max(revision),0) FROM publication_engagement WHERE owner_id=NEW.owner_id
    AND project_id=NEW.project_id AND commitment_id=NEW.commitment_id)
    OR EXISTS (SELECT 1 FROM publication_engagement WHERE owner_id=NEW.owner_id AND project_id=NEW.project_id
      AND commitment_id=NEW.commitment_id AND cohort_id<>NEW.cohort_id)
  BEGIN SELECT RAISE(ABORT, 'publication engagement requires the next same-cohort revision'); END;
  CREATE TRIGGER publication_reach_report_revision_guard BEFORE INSERT ON publication_reach_reports
  WHEN NEW.revision<>1+(SELECT coalesce(max(revision),0) FROM publication_reach_reports WHERE owner_id=NEW.owner_id
    AND project_id=NEW.project_id AND commitment_id=NEW.commitment_id)
  BEGIN SELECT RAISE(ABORT, 'publication reach report requires the next revision'); END;
  CREATE TRIGGER publication_engagement_immutable BEFORE UPDATE ON publication_engagement
  BEGIN SELECT RAISE(ABORT, 'publication engagement is immutable'); END;
  CREATE TRIGGER publication_engagement_retained BEFORE DELETE ON publication_engagement
  BEGIN SELECT RAISE(ABORT, 'publication engagement is immutable'); END;
  CREATE TRIGGER publication_reach_report_immutable BEFORE UPDATE ON publication_reach_reports
  BEGIN SELECT RAISE(ABORT, 'publication reach report is immutable'); END;
  CREATE TRIGGER publication_reach_report_retained BEFORE DELETE ON publication_reach_reports
  BEGIN SELECT RAISE(ABORT, 'publication reach report is immutable'); END;
  `,
  `
  CREATE TABLE wechat_article_read_grants (
    owner_id TEXT NOT NULL,project_id TEXT NOT NULL,account_id TEXT NOT NULL,version INTEGER NOT NULL CHECK(version>0),revoked_at INTEGER,
    PRIMARY KEY(owner_id,account_id),UNIQUE(owner_id,project_id,account_id),
    FOREIGN KEY(owner_id,project_id) REFERENCES projects(owner_id,id)
  ) STRICT;
  CREATE TABLE wechat_article_reads (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,owner_id TEXT NOT NULL,project_id TEXT NOT NULL,account_id TEXT NOT NULL,
    published_on TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),captured_at INTEGER NOT NULL,
    source_digest TEXT NOT NULL,snapshot_digest TEXT NOT NULL,snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
    UNIQUE(owner_id,account_id,published_on,revision),
    FOREIGN KEY(owner_id,project_id,account_id) REFERENCES wechat_article_read_grants(owner_id,project_id,account_id)
  ) STRICT;
  CREATE INDEX wechat_article_reads_owner_cursor ON wechat_article_reads(owner_id,sequence);
  CREATE TRIGGER wechat_article_read_immutable BEFORE UPDATE ON wechat_article_reads
  BEGIN SELECT RAISE(ABORT, 'wechat article observation is immutable'); END;
  CREATE TRIGGER wechat_article_read_retained BEFORE DELETE ON wechat_article_reads
  BEGIN SELECT RAISE(ABORT, 'wechat article observation is immutable'); END;
  `,
  `
  CREATE TABLE wechat_read_backfills (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,owner_id TEXT NOT NULL,project_id TEXT NOT NULL,id TEXT NOT NULL,account_id TEXT NOT NULL,
    grant_version INTEGER NOT NULL CHECK(grant_version>0),begin_on TEXT NOT NULL,end_on TEXT NOT NULL,next_on TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','blocked','completed','cancelled')),due_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),last_reason TEXT,provider_code INTEGER,checked_at INTEGER,
    claim_token TEXT,claim_expires_at INTEGER,created_at INTEGER NOT NULL,
    CHECK(begin_on<=next_on AND next_on<=end_on),CHECK((claim_token IS NULL)=(claim_expires_at IS NULL)),
    CHECK(claim_token IS NULL OR state='pending'),
    UNIQUE(owner_id,project_id,id),
    FOREIGN KEY(owner_id,project_id,account_id) REFERENCES wechat_article_read_grants(owner_id,project_id,account_id)
  ) STRICT;
  CREATE INDEX wechat_backfills_owner_cursor ON wechat_read_backfills(owner_id,sequence);
  CREATE INDEX wechat_backfills_due ON wechat_read_backfills(owner_id,account_id,due_at) WHERE state='pending';
  `,
  `
  CREATE TABLE wechat_reach_reports (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, owner_id TEXT NOT NULL,project_id TEXT NOT NULL,account_id TEXT NOT NULL,
    article_id TEXT NOT NULL,published_on TEXT NOT NULL,window_days INTEGER NOT NULL CHECK(window_days BETWEEN 1 AND 30),
    revision INTEGER NOT NULL CHECK(revision>0),digest TEXT NOT NULL,recorded_at INTEGER NOT NULL,report TEXT NOT NULL CHECK(json_valid(report)),
    UNIQUE(owner_id,account_id,published_on,article_id,window_days,revision),
    FOREIGN KEY(owner_id,project_id,account_id) REFERENCES wechat_article_read_grants(owner_id,project_id,account_id)
  ) STRICT;
  CREATE INDEX wechat_reach_reports_owner_cursor ON wechat_reach_reports(owner_id,sequence);
  CREATE TRIGGER wechat_reach_reports_revision_guard BEFORE INSERT ON wechat_reach_reports
  WHEN NEW.revision<>1+(SELECT coalesce(max(revision),0) FROM wechat_reach_reports WHERE owner_id=NEW.owner_id
    AND account_id=NEW.account_id AND published_on=NEW.published_on AND article_id=NEW.article_id AND window_days=NEW.window_days)
  BEGIN SELECT RAISE(ABORT, 'wechat reach report requires the next revision'); END;
  CREATE TRIGGER wechat_reach_reports_immutable BEFORE UPDATE ON wechat_reach_reports
  BEGIN SELECT RAISE(ABORT, 'wechat reach report is immutable'); END;
  CREATE TRIGGER wechat_reach_reports_retained BEFORE DELETE ON wechat_reach_reports
  BEGIN SELECT RAISE(ABORT, 'wechat reach report is immutable'); END;
  `,
  `
  CREATE TABLE codex_finance_usage_links (
    owner_id TEXT NOT NULL,source_id TEXT NOT NULL,receipt_id TEXT NOT NULL,operation_id TEXT NOT NULL,
    finance_sequence INTEGER NOT NULL UNIQUE REFERENCES finance_receipts(sequence),
    usage_sequence INTEGER NOT NULL UNIQUE REFERENCES outbox(sequence),
    PRIMARY KEY(owner_id,source_id,receipt_id),UNIQUE(owner_id,operation_id)
  ) STRICT;
  CREATE TRIGGER codex_finance_usage_link_immutable BEFORE UPDATE ON codex_finance_usage_links
  BEGIN SELECT RAISE(ABORT, 'codex finance usage link is immutable'); END;
  CREATE TRIGGER codex_finance_usage_link_retained BEFORE DELETE ON codex_finance_usage_links
  BEGIN SELECT RAISE(ABORT, 'codex finance usage link is immutable'); END;
  `,
  `
  CREATE TABLE workspace_settings (
    owner_id TEXT PRIMARY KEY,
    roots TEXT NOT NULL CHECK(json_valid(roots) AND json_type(roots)='array'),
    session_reuse_max_age_ms INTEGER NOT NULL CHECK(session_reuse_max_age_ms > 0),
    version INTEGER NOT NULL CHECK(version > 0),
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE project_session_pins (
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    tool TEXT NOT NULL CHECK(tool IN ('codex', 'claude', 'dsh')),
    session_id TEXT NOT NULL,
    pinned_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id, project_id),
    FOREIGN KEY(owner_id, project_id) REFERENCES projects(owner_id, id)
  ) STRICT;
  `,
  `
  CREATE TABLE project_department (
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    department TEXT CHECK(department IN ('engineering','operations','lab')),
    stopped_at INTEGER,
    pause_until INTEGER,
    PRIMARY KEY(owner_id, project_id),
    FOREIGN KEY(owner_id, project_id) REFERENCES projects(owner_id, id)
  ) STRICT;
  CREATE INDEX project_department_pauses ON project_department(pause_until) WHERE pause_until IS NOT NULL;

  CREATE TABLE department_reports (
    sequence INTEGER PRIMARY KEY,
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    report_id TEXT NOT NULL,
    department TEXT NOT NULL,
    fact_key TEXT NOT NULL,
    fact_digest TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    body TEXT NOT NULL CHECK(json_valid(body)),
    superseded_at INTEGER,
    delivered_at INTEGER,
    reminded_at INTEGER,
    UNIQUE(owner_id, report_id),
    FOREIGN KEY(owner_id, project_id) REFERENCES projects(owner_id, id)
  ) STRICT;
  CREATE UNIQUE INDEX department_report_current ON department_reports(owner_id,project_id,department,fact_key)
    WHERE superseded_at IS NULL;
  CREATE INDEX department_reports_owner_cursor ON department_reports(owner_id,sequence);
  CREATE INDEX department_reports_pending ON department_reports(owner_id,received_at)
    WHERE superseded_at IS NULL AND delivered_at IS NULL;

  CREATE TABLE department_report_receipts (
    owner_id TEXT NOT NULL,
    report_id TEXT NOT NULL,
    digest TEXT NOT NULL,
    report_sequence INTEGER NOT NULL REFERENCES department_reports(sequence),
    PRIMARY KEY(owner_id,report_id)
  ) STRICT;

  CREATE TABLE project_directives (
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    directive_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL CHECK(json_valid(payload)),
    decided_at INTEGER NOT NULL,
    source_report_id TEXT,
    expires_at INTEGER,
    PRIMARY KEY(owner_id,directive_id),
    UNIQUE(owner_id,source_report_id),
    FOREIGN KEY(owner_id,project_id) REFERENCES projects(owner_id,id),
    FOREIGN KEY(owner_id,source_report_id) REFERENCES department_reports(owner_id,report_id)
  ) STRICT;
  CREATE INDEX project_directives_by_project ON project_directives(owner_id,project_id,decided_at);

  CREATE TABLE secretary_preferences (
    owner_id TEXT PRIMARY KEY,
    morning_minute INTEGER NOT NULL,
    evening_minute INTEGER NOT NULL,
    CHECK(morning_minute<evening_minute)
  ) STRICT;

  CREATE TABLE secretary_feed (
    sequence INTEGER PRIMARY KEY,
    owner_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('immediate','morning','evening','directive')),
    created_at INTEGER NOT NULL,
    local_day TEXT,
    body TEXT NOT NULL CHECK(json_valid(body)),
    UNIQUE(owner_id,kind,local_day)
  ) STRICT;
  CREATE INDEX secretary_feed_by_owner ON secretary_feed(owner_id,sequence);
  `,
  `
  CREATE TABLE reading_signals (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id TEXT NOT NULL,
    source TEXT NOT NULL,
    external_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK(action IN ('share','repost','favorite','like','read')),
    url TEXT NOT NULL,
    title TEXT,
    text TEXT,
    occurred_at INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    UNIQUE(owner_id,source,external_id,action)
  ) STRICT;
  CREATE INDEX reading_signals_by_time ON reading_signals(owner_id,occurred_at);
  CREATE TABLE operations_schedules (
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    job TEXT NOT NULL CHECK(job IN ('wechat_topics')),
    minute INTEGER NOT NULL CHECK(minute BETWEEN 0 AND 1439),
    last_run_day TEXT,
    PRIMARY KEY(owner_id,project_id,job),
    FOREIGN KEY(owner_id,project_id) REFERENCES projects(owner_id,id)
  ) STRICT;
  CREATE TABLE topic_rounds (
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    report_id TEXT NOT NULL,
    day TEXT NOT NULL,
    agent TEXT NOT NULL,
    topics TEXT NOT NULL CHECK(json_valid(topics)),
    created_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,report_id),
    FOREIGN KEY(owner_id,report_id) REFERENCES department_reports(owner_id,report_id)
  ) STRICT;
  CREATE TABLE operations_drafts (
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    directive_id TEXT NOT NULL,
    report_id TEXT NOT NULL,
    option_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('writing','written','failed')),
    directory TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    detail TEXT,
    PRIMARY KEY(owner_id,directive_id)
  ) STRICT;
  `,
  `
  CREATE TABLE agent_assignments (
    owner_id TEXT NOT NULL,
    role TEXT NOT NULL,
    agent TEXT NOT NULL CHECK(agent IN ('claude','codex','dsh')),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,role)
  ) STRICT;
  `,
  `
  CREATE TABLE hosts (
    owner_id TEXT NOT NULL,
    alias TEXT NOT NULL,
    label TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    added_at INTEGER NOT NULL,
    checked_at INTEGER,
    reachable INTEGER CHECK(reachable IN (0,1)),
    detail TEXT,
    PRIMARY KEY(owner_id,alias)
  ) STRICT;
  `,
  `
  CREATE TABLE operations_publish_hosts (
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    host TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,project_id)
  ) STRICT;
  CREATE TABLE operations_publications (
    owner_id TEXT NOT NULL,
    draft_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    report_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('waiting','publishing','published','held','failed')),
    host TEXT,
    media_id TEXT,
    created_at INTEGER NOT NULL,
    finished_at INTEGER,
    detail TEXT,
    PRIMARY KEY(owner_id,draft_id)
  ) STRICT;
  `,
  `
  ALTER TABLE operations_publications ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
  `,
  `
  CREATE TABLE engineering_patrol (
    owner_id TEXT PRIMARY KEY,
    last_run_day TEXT NOT NULL,
    ran_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE engineering_stalls (
    owner_id TEXT NOT NULL,
    report_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    raised_at INTEGER NOT NULL,
    handled_at INTEGER,
    outcome TEXT,
    PRIMARY KEY(owner_id,report_id)
  ) STRICT;
  `,
  `
  CREATE TABLE secretary_messages (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    text TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('thinking','answered','failed')),
    reply TEXT,
    actions TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(actions)),
    answered_at INTEGER,
    PRIMARY KEY(owner_id,id)
  ) STRICT;
  CREATE TABLE secretary_brief_notes (
    owner_id TEXT NOT NULL,
    feed_sequence INTEGER NOT NULL,
    text TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,feed_sequence)
  ) STRICT;
  CREATE TABLE secretary_notifications (
    owner_id TEXT PRIMARY KEY,
    last_sequence INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE secretary_sessions (
    owner_id TEXT PRIMARY KEY,
    agent TEXT NOT NULL,
    session_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    turns INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  `,
  `
  ALTER TABLE secretary_notifications ADD COLUMN last_immediate_sequence INTEGER NOT NULL DEFAULT 0;
  UPDATE secretary_notifications SET last_immediate_sequence=last_sequence;
  `,
  `
  CREATE TABLE department_calls (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, project_id TEXT, role TEXT NOT NULL, agent TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('held','settled','unknown')), started_at INTEGER NOT NULL,
    finished_at INTEGER, usage TEXT CHECK(usage IS NULL OR json_valid(usage)), day TEXT NOT NULL
  ) STRICT;
  CREATE INDEX department_calls_by_day ON department_calls(owner_id,day,role);
  CREATE TABLE department_call_limits (
    owner_id TEXT NOT NULL, department TEXT NOT NULL CHECK(department IN ('secretary','engineering','operations')),
    daily_limit INTEGER NOT NULL CHECK(daily_limit >= 0), PRIMARY KEY(owner_id,department)
  ) STRICT;
  CREATE TABLE draft_approvals (
    owner_id TEXT NOT NULL, report_id TEXT NOT NULL, digest TEXT NOT NULL, host TEXT,
    PRIMARY KEY(owner_id,report_id)
  ) STRICT;
  CREATE TABLE engineering_scopes (owner_id TEXT NOT NULL, project_id TEXT NOT NULL, spec TEXT NOT NULL, PRIMARY KEY(owner_id,project_id)) STRICT;
  CREATE TABLE engineering_delivery (
    owner_id TEXT NOT NULL, report_id TEXT NOT NULL, project_id TEXT NOT NULL, project_version INTEGER NOT NULL,
    goal TEXT NOT NULL, state TEXT NOT NULL, check_digest TEXT, evidence TEXT, finished_at INTEGER, PRIMARY KEY(owner_id,report_id)
  ) STRICT;
  CREATE TABLE article_links (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, draft_id TEXT NOT NULL, digest TEXT NOT NULL,
    account_id TEXT NOT NULL, article_id TEXT NOT NULL, published_at INTEGER NOT NULL, cohort TEXT NOT NULL,
    PRIMARY KEY(owner_id,draft_id), UNIQUE(owner_id,account_id,article_id)
  ) STRICT;
  CREATE TABLE article_windows (
    owner_id TEXT NOT NULL, draft_id TEXT NOT NULL, hours INTEGER NOT NULL, due_at INTEGER NOT NULL,
    state TEXT NOT NULL, read_users INTEGER, source TEXT, recorded_at INTEGER, requested_at INTEGER,
    PRIMARY KEY(owner_id,draft_id,hours), FOREIGN KEY(owner_id,draft_id) REFERENCES article_links(owner_id,draft_id)
  ) STRICT;
  `,
  `
  ALTER TABLE engineering_delivery ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE engineering_delivery ADD COLUMN retry_at INTEGER;
  ALTER TABLE engineering_delivery ADD COLUMN wait_reason TEXT;
  CREATE TABLE engineering_delivery_attempts (
    owner_id TEXT NOT NULL, report_id TEXT NOT NULL, attempt INTEGER NOT NULL,
    agent TEXT NOT NULL, session_id TEXT, resulting_session_id TEXT,
    context TEXT NOT NULL CHECK(json_valid(context)), state TEXT NOT NULL,
    evidence TEXT CHECK(evidence IS NULL OR json_valid(evidence)),
    started_at INTEGER NOT NULL, finished_at INTEGER,
    PRIMARY KEY(owner_id,report_id,attempt),
    FOREIGN KEY(owner_id,report_id) REFERENCES engineering_delivery(owner_id,report_id)
  ) STRICT;
  CREATE TABLE operations_draft_jobs (
    owner_id TEXT NOT NULL, draft_id TEXT NOT NULL,
    stage TEXT NOT NULL CHECK(stage IN ('write','review')),
    state TEXT NOT NULL CHECK(state IN ('pending','running','waiting','blocked','complete')),
    retry_at INTEGER, reason TEXT, revision INTEGER NOT NULL DEFAULT 0, title TEXT,
    updated_at INTEGER NOT NULL, PRIMARY KEY(owner_id,draft_id)
  ) STRICT;
  CREATE TABLE content_reviews (
    owner_id TEXT NOT NULL, draft_id TEXT NOT NULL, review_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('prepared','waiting','running','passed','rejected','unknown')),
    agent TEXT NOT NULL, package_digest TEXT NOT NULL, upload_digest TEXT,
    snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)),
    result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
    created_at INTEGER NOT NULL, finished_at INTEGER,
    PRIMARY KEY(owner_id,review_id)
  ) STRICT;
  CREATE INDEX content_reviews_by_draft ON content_reviews(owner_id,draft_id,created_at);
  CREATE TABLE article_publication_evidence (
    owner_id TEXT NOT NULL, draft_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('manual','external')),
    reference TEXT NOT NULL, evidence_digest TEXT NOT NULL,
    receipt_json TEXT NOT NULL CHECK(json_valid(receipt_json)),
    recorded_at INTEGER NOT NULL,
    window_policy TEXT NOT NULL CHECK(window_policy IN ('calendar','elapsed')),
    PRIMARY KEY(owner_id,draft_id)
  ) STRICT;
  CREATE TABLE article_window_specs (
    owner_id TEXT NOT NULL, draft_id TEXT NOT NULL, hours INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('calendar','elapsed')),
    period_days INTEGER, stat_date TEXT, label TEXT NOT NULL,
    PRIMARY KEY(owner_id,draft_id,hours)
  ) STRICT;
  CREATE TABLE secretary_notification_deliveries (
    owner_id TEXT NOT NULL,
    feed_sequence INTEGER NOT NULL REFERENCES secretary_feed(sequence),
    kind TEXT NOT NULL CHECK(kind IN ('immediate','morning','evening')),
    feed_created_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','sending','accepted','failed','suppressed','unknown')),
    title TEXT, body TEXT,
    attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),
    cycle_attempts INTEGER NOT NULL DEFAULT 0 CHECK(cycle_attempts>=0),
    next_attempt_at INTEGER, last_error TEXT, suppression_reason TEXT, accepted_at INTEGER,
    claim_token TEXT, lease_until INTEGER,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,feed_sequence)
  );
  CREATE INDEX secretary_notification_due
    ON secretary_notification_deliveries(owner_id,state,next_attempt_at,feed_sequence);
  CREATE TABLE secretary_notification_attempts (
    owner_id TEXT NOT NULL, feed_sequence INTEGER NOT NULL,
    attempt_no INTEGER NOT NULL CHECK(attempt_no>0),
    attempt_id TEXT NOT NULL UNIQUE,
    started_at INTEGER NOT NULL, finished_at INTEGER,
    state TEXT NOT NULL CHECK(state IN ('sending','accepted','failed','unknown')),
    error TEXT,
    PRIMARY KEY(owner_id,feed_sequence,attempt_no),
    FOREIGN KEY(owner_id,feed_sequence)
      REFERENCES secretary_notification_deliveries(owner_id,feed_sequence)
  );
  `,
  `
  -- Earlier delivery code used done even without an acceptance check. Keep the original
  -- evidence and completion time, but only retain verified status with a saved passing check.
  UPDATE engineering_delivery SET state='unverified'
  WHERE state='done' AND CASE WHEN json_valid(goal) THEN
    CASE WHEN json_type(goal,'$.check')='text' AND length(trim(json_extract(goal,'$.check')))>0
      AND check_digest IS NOT NULL AND length(trim(check_digest))>0 THEN
      CASE WHEN json_valid(evidence) THEN json_type(evidence,'$.passed')='true' ELSE 0 END
    ELSE 0 END
  ELSE 0 END IS NOT 1;
  `,
  `
  ALTER TABLE employees ADD COLUMN name TEXT;
  ALTER TABLE employees ADD COLUMN department TEXT;
  ALTER TABLE employees ADD COLUMN instructions TEXT NOT NULL DEFAULT '';
  ALTER TABLE employees ADD COLUMN preferred_runtime TEXT;
  ALTER TABLE engineering_delivery ADD COLUMN employee_id TEXT REFERENCES employees(id);
  ALTER TABLE engineering_delivery ADD COLUMN actual_runtime TEXT;
  ALTER TABLE engineering_delivery ADD COLUMN accepted_at INTEGER;
  ALTER TABLE engineering_delivery ADD COLUMN detail TEXT;
  CREATE INDEX engineering_employee_jobs ON engineering_delivery(owner_id,employee_id);
  `,
  `
  ALTER TABLE engineering_delivery ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE engineering_delivery ADD COLUMN requested_runtime TEXT;
  ALTER TABLE engineering_delivery ADD COLUMN exit_confirmed INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE engineering_delivery ADD COLUMN checkout TEXT;
  CREATE TABLE engineering_attempt_history (
    owner_id TEXT NOT NULL, report_id TEXT NOT NULL, attempt INTEGER NOT NULL,
    runtime TEXT, detail TEXT NOT NULL, evidence TEXT, checkout TEXT, finished_at INTEGER,
    PRIMARY KEY(owner_id,report_id,attempt),
    FOREIGN KEY(owner_id,report_id) REFERENCES engineering_delivery(owner_id,report_id)
  ) STRICT;
  `,
  `
  ALTER TABLE engineering_delivery ADD COLUMN worktree TEXT;
  ALTER TABLE engineering_delivery ADD COLUMN worker_pid INTEGER;
  ALTER TABLE engineering_delivery ADD COLUMN artifact_summary TEXT;
  CREATE TABLE engineering_editorial_handoffs (
    owner_id TEXT NOT NULL, report_id TEXT NOT NULL, draft_id TEXT NOT NULL, employee_id TEXT NOT NULL,
    project_id TEXT NOT NULL, material TEXT NOT NULL CHECK(json_valid(material)), writer_runtime TEXT, PRIMARY KEY(owner_id,report_id),
    UNIQUE(owner_id,draft_id), FOREIGN KEY(owner_id,report_id) REFERENCES engineering_delivery(owner_id,report_id),
    FOREIGN KEY(owner_id,employee_id) REFERENCES employees(owner_id,id)
  ) STRICT;
  `,
  `
  ALTER TABLE engineering_delivery ADD COLUMN employee_snapshot TEXT CHECK(employee_snapshot IS NULL OR json_valid(employee_snapshot));
  ALTER TABLE engineering_delivery ADD COLUMN editor_snapshot TEXT CHECK(editor_snapshot IS NULL OR json_valid(editor_snapshot));
  ALTER TABLE engineering_delivery_attempts ADD COLUMN employee_snapshot TEXT CHECK(employee_snapshot IS NULL OR json_valid(employee_snapshot));
  ALTER TABLE engineering_editorial_handoffs ADD COLUMN employee_snapshot TEXT CHECK(employee_snapshot IS NULL OR json_valid(employee_snapshot));
  `,
  `
  ALTER TABLE engineering_delivery ADD COLUMN requested_session TEXT CHECK(requested_session IS NULL OR json_valid(requested_session));
  ALTER TABLE engineering_delivery ADD COLUMN relayed_at INTEGER;
  ALTER TABLE secretary_messages ADD COLUMN origin TEXT NOT NULL DEFAULT 'owner';
  CREATE TABLE IF NOT EXISTS secretary_spoken (
    owner_id TEXT NOT NULL,
    report_id TEXT NOT NULL,
    spoken_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,report_id)
  ) STRICT;
  `,
  employeeTeamMigration,
  deliveryReviewMigration,
  ideaExplorationMigration,
  secretaryTeamMigration,
  workRequestAssignmentMigration,
  workspaceRegistryMigration,
  // What the Owner said when he asked the writer to revise a draft after reading its review.
  'ALTER TABLE operations_draft_jobs ADD COLUMN owner_note TEXT;',
  // The skill the Owner pinned for a step (写稿 / 审稿). No row means the agent picks one from its own list.
  `
  CREATE TABLE agent_skills (
    owner_id TEXT NOT NULL,
    role TEXT NOT NULL,
    skill TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,role)
  ) STRICT;
  `,
  // What the secretary calls the Owner. No row means the default, 老板.
  `
  CREATE TABLE owner_title (
    owner_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  `,
  // The secretary's untouched default instructions stop saying "Owner", which the Owner reads in 编辑档案.
  `
  UPDATE employees SET instructions='按老板已批准的目标、优先级和预算派工，跟进承诺及依赖，基于证据汇报；方向和新增授权交老板决定。'
    WHERE instructions='按 Owner 已批准的目标、优先级和预算派工，跟进承诺及依赖，基于证据汇报；方向和新增授权交 Owner 决定。';
  `,
  // Pictures the Owner attached to a message for the secretary.
  `
  CREATE TABLE secretary_message_images (
    owner_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    position INTEGER NOT NULL CHECK(position BETWEEN 1 AND 4),
    mime TEXT NOT NULL CHECK(mime IN ('image/png','image/jpeg','image/gif','image/webp')),
    data BLOB NOT NULL,
    PRIMARY KEY(owner_id,message_id,position)
  ) STRICT;
  `,
  // 研发部 no longer verifies work: the agent's own account is the result. Work waiting for review or returned for
  // changes now waits in In Review for the 老板; work marked unverified had already been reported as finished, so it is done. A returned job was never relayed as finished, so it is marked relayed rather
  // than announced again. Checks that were still queued, running or unresolved can no longer run or be confirmed.
  // A default engineer whose instructions were never edited stops promising a QA handoff.
  `
  UPDATE engineering_delivery SET relayed_at=coalesce(relayed_at,finished_at,CAST(unixepoch('subsec')*1000 AS INTEGER))
    WHERE state='returned';
  UPDATE engineering_delivery SET state='in_review' WHERE state IN ('review','returned');
  UPDATE engineering_delivery SET state='done' WHERE state='unverified';
  UPDATE engineering_qa_requests SET state='cancelled',finished_at=coalesce(finished_at,CAST(unixepoch('subsec')*1000 AS INTEGER))
    WHERE state IN ('queued','running','draining','unknown');
  UPDATE employees SET instructions='复现问题、实现修复并自测；做完说清改了什么、怎么看效果、还有什么没做完。'
    WHERE role='engineer' AND instructions='复现问题、实现修复并自测，保存版本、测试证据和已知限制；将冻结产物交独立 QA 验收。';
  `,
  // The laboratory no longer has a colleague review its conclusions: a research report goes straight to the 老板.
  // Review attempts that never started are cancelled; one that started waits for the usual stopped-process check.
  // The run then concludes from its delivered report on the next tick.
  `
  UPDATE reservations SET state='released',used=0 WHERE state='held' AND dispatch_id IN (SELECT a.dispatch_id
    FROM idea_exploration_attempts a JOIN dispatches d ON d.id=a.dispatch_id WHERE a.stage='review' AND d.state IN ('queued','claimed'));
  UPDATE local_placements SET state='released',updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE state<>'released'
    AND dispatch_id IN (SELECT a.dispatch_id FROM idea_exploration_attempts a JOIN dispatches d ON d.id=a.dispatch_id
      WHERE a.stage='review' AND d.state IN ('queued','claimed'));
  UPDATE tasks SET state='cancelled',updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE state='queued' AND id IN (SELECT a.task_id
    FROM idea_exploration_attempts a JOIN dispatches d ON d.id=a.dispatch_id WHERE a.stage='review' AND d.state IN ('queued','claimed'));
  UPDATE idea_exploration_attempts SET finished_at=coalesce(finished_at,CAST(unixepoch('subsec')*1000 AS INTEGER))
    WHERE stage='review' AND dispatch_id IN (SELECT id FROM dispatches WHERE state IN ('queued','claimed'));
  UPDATE dispatches SET state='cancelled',lease_owner=NULL,lease_expires_at=NULL
    WHERE state IN ('queued','claimed') AND id IN (SELECT dispatch_id FROM idea_exploration_attempts WHERE stage='review');
  UPDATE idea_explorations SET wait_reason=NULL,retry_at=NULL WHERE wait_reason='owner_review_required';
  `,
  // The secretary now relays patrol work too. Work that ended before this is not announced all at once.
  `
  UPDATE engineering_delivery SET relayed_at=coalesce(finished_at,CAST(unixepoch('subsec')*1000 AS INTEGER))
    WHERE requested_session IS NULL AND relayed_at IS NULL AND state IN ('in_review','done','blocked','unknown_start');
  `,
  // Words the 老板 adds while a job waits or runs are kept for its next attempt; each attempt records the ones it got.
  `
  ALTER TABLE engineering_delivery ADD COLUMN pending_notes TEXT CHECK(pending_notes IS NULL OR json_valid(pending_notes));
  ALTER TABLE engineering_delivery_attempts ADD COLUMN owner_notes TEXT CHECK(owner_notes IS NULL OR json_valid(owner_notes));
  `,
  // Ticket keys (docs/adr/003-tickets.md): one prefix per project, and an index from key to the department record that
  // owns the work and its state. Existing engineering work gets its keys when the department starts.
  `
  CREATE TABLE project_ticket_prefixes (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, prefix TEXT NOT NULL CHECK(prefix GLOB '[A-Z][A-Z]*' AND length(prefix) BETWEEN 2 AND 5),
    next_seq INTEGER NOT NULL CHECK(next_seq>0), PRIMARY KEY(owner_id,project_id), UNIQUE(owner_id,prefix)
  ) STRICT;
  CREATE TABLE tickets (
    owner_id TEXT NOT NULL, key TEXT NOT NULL, project_id TEXT NOT NULL, seq INTEGER NOT NULL CHECK(seq>0),
    department TEXT NOT NULL, title TEXT NOT NULL, record_kind TEXT NOT NULL, record_id TEXT NOT NULL,
    generation INTEGER NOT NULL DEFAULT 1 CHECK(generation>0), keep_open_generation INTEGER, created_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,key), UNIQUE(owner_id,project_id,seq), UNIQUE(owner_id,record_kind,record_id)
  ) STRICT;
  ALTER TABLE engineering_delivery ADD COLUMN ticket_key TEXT;
  CREATE UNIQUE INDEX engineering_delivery_ticket ON engineering_delivery(owner_id,ticket_key) WHERE ticket_key IS NOT NULL;
  `,
  // The current ticket per project: the one the 老板 last gave work for. Department work never moves it.
  `
  CREATE TABLE ticket_focus (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, ticket_key TEXT NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,project_id), FOREIGN KEY(owner_id,ticket_key) REFERENCES tickets(owner_id,key)
  ) STRICT;
  `,
  // PRs delivering a ticket (docs/adr/003-tickets.md §6): a PR belongs to at most one ticket and one delivery
  // generation. closed_by marks work its merged PRs closed, so the secretary says so once.
  `
  CREATE TABLE ticket_pull_requests (
    owner_id TEXT NOT NULL, repo TEXT NOT NULL, number INTEGER NOT NULL CHECK(number>0), ticket_key TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK(generation>0), head_branch TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL,
    link_source TEXT NOT NULL CHECK(link_source IN ('branch','title')),
    observed_state TEXT NOT NULL CHECK(observed_state IN ('open','merged','closed')), merged_at INTEGER,
    observed_at INTEGER NOT NULL, excluded_at INTEGER, PRIMARY KEY(owner_id,repo,number),
    FOREIGN KEY(owner_id,ticket_key) REFERENCES tickets(owner_id,key)
  ) STRICT;
  CREATE INDEX ticket_pull_requests_ticket ON ticket_pull_requests(owner_id,ticket_key,generation);
  ALTER TABLE engineering_delivery ADD COLUMN closed_by TEXT;
  `,
  // When the current delivery generation began: a PR first seen after a reopen that merged or closed before it belongs
  // to the earlier work, not to this round.
  `
  ALTER TABLE tickets ADD COLUMN generation_started_at INTEGER;
  `,
  // A DSH session can contain many turns. Recover only the prompt submitted by this local operation.
  `
  ALTER TABLE workspace_session_uses ADD COLUMN dsh_checkpoint TEXT CHECK(dsh_checkpoint IS NULL OR json_valid(dsh_checkpoint));
  `,
  // A revision compares the folder it starts from with the one it leaves: the baseline records what the writer was
  // given, bound to the operation and revision that must change it.
  `
  CREATE TABLE operations_draft_inputs (
    owner_id TEXT NOT NULL, draft_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>=0),
    operation_id TEXT NOT NULL, digest TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,draft_id,revision)
  ) STRICT;
  `,
  // Which readings a topic round already turned into candidates. A day is read more than once, so the day is not the
  // marker: each round records the reading signals it consumed.
  `
  CREATE TABLE topic_round_inputs (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, report_id TEXT NOT NULL,
    sequence INTEGER NOT NULL CHECK(sequence>0), created_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,project_id,sequence)
  ) STRICT;
  CREATE INDEX topic_round_inputs_report ON topic_round_inputs(owner_id,report_id);
  `,
  // Topic rounds still owed to the Owner. Asking survives a restart: the request is durable and the daemon picks it
  // up again, so a crash, a busy department or a missing agent never silently drops it.
  `
  CREATE TABLE topic_round_requests (
    owner_id TEXT NOT NULL, request_id TEXT NOT NULL, project_id TEXT NOT NULL, day TEXT,
    state TEXT NOT NULL CHECK(state IN ('pending','running','done','failed')), detail TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(owner_id,request_id)
  ) STRICT;
  CREATE INDEX topic_round_requests_pending ON topic_round_requests(owner_id,state,created_at);
  `,
  // A draft the Owner started by sending links himself: his links and angle are the brief, so no topic round stands
  // between what he sent and the article he asked for.
  `
  CREATE TABLE operations_owner_briefs (
    owner_id TEXT NOT NULL, draft_id TEXT NOT NULL, project_id TEXT NOT NULL,
    title TEXT NOT NULL, angle TEXT NOT NULL, urls TEXT NOT NULL CHECK(json_valid(urls)), note TEXT,
    created_at INTEGER NOT NULL, PRIMARY KEY(owner_id,draft_id)
  ) STRICT;
  `,
  // Which revision of the draft the 草稿箱 entry holds: an upload is not a publication, so a revised version replaces
  // the same draft. Without it the 汇报 could not say which version it covered.
  `
  ALTER TABLE operations_publications ADD COLUMN uploaded_revision INTEGER CHECK(uploaded_revision IS NULL OR uploaded_revision>=0);
  ALTER TABLE operations_publications ADD COLUMN replaced_revision INTEGER CHECK(replaced_revision IS NULL OR replaced_revision>=0);
  ALTER TABLE operations_publications ADD COLUMN uploaded_report_id TEXT;
  ALTER TABLE operations_publications ADD COLUMN uploaded_at INTEGER;
  UPDATE operations_publications AS p SET uploaded_report_id=report_id,uploaded_at=finished_at,
    uploaded_revision=coalesce((SELECT j.revision FROM operations_draft_jobs j
      WHERE j.owner_id=p.owner_id AND j.draft_id=p.draft_id),0)
    WHERE state='published' AND media_id IS NOT NULL;
  `,
  `
  CREATE TABLE operations_publication_confirmations (
    owner_id TEXT NOT NULL, draft_id TEXT NOT NULL, confirmed_at INTEGER NOT NULL, secretary_message_id TEXT,
    PRIMARY KEY(owner_id,draft_id),
    FOREIGN KEY(owner_id,draft_id) REFERENCES operations_drafts(owner_id,directive_id)
  ) STRICT;
  `,
  // The 工单 status timeline (docs/adr/005-ticket-status-timeline.md): one row per status change or status action
  // (a note he added, "先别收尾"). Existing work is backfilled once when the department starts; backfilled rows carry
  // the evidence they were derived from, and gaps are marked instead of invented.
  `
  CREATE TABLE ticket_status_events (
    id INTEGER PRIMARY KEY,
    owner_id TEXT NOT NULL,
    ticket_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('status','note','keep_open','backfill')),
    from_status TEXT CHECK(from_status IS NULL OR from_status IN ('backlog','todo','in_progress','in_review','done','blocked','cancelled')),
    to_status TEXT CHECK(to_status IS NULL OR to_status IN ('backlog','todo','in_progress','in_review','done','blocked','cancelled')),
    actor TEXT NOT NULL CHECK(actor IN ('owner','secretary','employee','system')),
    reason TEXT,
    report_id TEXT,
    attempt INTEGER CHECK(attempt IS NULL OR attempt>0),
    pr_number INTEGER CHECK(pr_number IS NULL OR pr_number>0),
    pr_repo TEXT,
    created_at INTEGER NOT NULL,
    backfilled INTEGER NOT NULL DEFAULT 0 CHECK(backfilled IN (0,1)),
    history_missing INTEGER NOT NULL DEFAULT 0 CHECK(history_missing IN (0,1)),
    dedupe_key TEXT,
    UNIQUE(owner_id,ticket_key,dedupe_key),
    FOREIGN KEY(owner_id,ticket_key) REFERENCES tickets(owner_id,key) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX ticket_status_events_ticket ON ticket_status_events(owner_id,ticket_key,created_at,id);
  `,
  // An article about research the lab already did: the brief names those research tickets, so the writer reads the
  // research sessions themselves instead of a two-line summary of them.
  `
  ALTER TABLE operations_owner_briefs ADD COLUMN research TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(research));
  `,
  // A ticket's worktree is removed after the ticket is closed, once nothing in it would be lost. A worktree that still
  // holds uncommitted or unpushed work is kept and says why; a reopened ticket creates its worktree again.
  `
  ALTER TABLE engineering_delivery ADD COLUMN worktree_removed_at INTEGER;
  ALTER TABLE engineering_delivery ADD COLUMN worktree_kept TEXT;
  ALTER TABLE engineering_delivery ADD COLUMN worktree_checked_at INTEGER;
  ALTER TABLE engineering_delivery ADD COLUMN worktree_branch TEXT;
  ALTER TABLE engineering_delivery ADD COLUMN worktree_head TEXT;
  `,
  // Same-project parallel work: when on, new engineering tickets each get their own worktree, so tickets of one
  // project may run side by side. Off (no row) keeps one ticket at a time per project checkout.
  `
  CREATE TABLE engineering_settings (
    owner_id TEXT PRIMARY KEY,
    parallel_worktrees INTEGER NOT NULL CHECK(parallel_worktrees IN (0,1)),
    updated_at INTEGER NOT NULL
  ) STRICT;
  `,
  // How many engineering tickets run at once across all projects; two unless the Owner changes it.
  `
  ALTER TABLE engineering_settings ADD COLUMN max_running INTEGER NOT NULL DEFAULT 2 CHECK(max_running BETWEEN 1 AND 8);
  `,
  // Artifact manifests were a full copy of a workspace's artifact list, written again on every new artifact. The list
  // is workspace_artifacts itself, so it is now read from there; the copies grew the database by hundreds of MB.
  `
  DROP TABLE IF EXISTS workspace_artifact_manifests;
  `,
  // A week after a draft's ticket closes, its call process files (prompt, input, sources, raw output) are removed;
  // the record stays and says so.
  `
  ALTER TABLE workspace_artifacts ADD COLUMN pruned_at INTEGER;
  `,
  // Direct draft creation keeps its receipt in the same commit as the brief and queued writer.
  `
  ALTER TABLE operations_owner_briefs ADD COLUMN operation_id TEXT;
  ALTER TABLE operations_owner_briefs ADD COLUMN request_digest TEXT;
  CREATE UNIQUE INDEX operations_owner_briefs_operation ON operations_owner_briefs(owner_id,operation_id)
    WHERE operation_id IS NOT NULL;
  `,
  // A provider can finish successfully while returning text the scheduled topic round cannot use.
  `
  CREATE TABLE scheduled_topic_parse_failures (
    owner_id TEXT NOT NULL, project_id TEXT NOT NULL, day TEXT NOT NULL,
    input_key TEXT NOT NULL, attempt INTEGER NOT NULL CHECK(attempt > 0), failed_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,project_id,day,input_key,attempt),
    FOREIGN KEY(owner_id,project_id) REFERENCES projects(owner_id,id)
  ) STRICT;
  `,
  cancelledPublicationDecisionsMigration,
  operationsPublicationMigration,
  uploadReconciliationMigration,
  `
  -- Retain this numbered migration to open databases from builds that had the retired editorial trial.
  -- Retired: existing receipts and claim metadata are read for history and safe legacy admission.
  -- Historical 'pika' drafts never enter the standard writer.
  ALTER TABLE operations_draft_jobs ADD COLUMN execution_lane TEXT NOT NULL DEFAULT 'legacy' CHECK(execution_lane IN ('legacy','pika'));
  ALTER TABLE operations_draft_jobs ADD COLUMN pika_claim_id TEXT;
  ALTER TABLE operations_draft_jobs ADD COLUMN pika_scope TEXT;
  ALTER TABLE operations_draft_jobs ADD COLUMN route_epoch INTEGER NOT NULL DEFAULT 1 CHECK(route_epoch > 0);
  CREATE TABLE operations_pika_attempts (
    owner_id TEXT NOT NULL, draft_id TEXT NOT NULL, route_epoch INTEGER NOT NULL, revision INTEGER NOT NULL,
    stage TEXT NOT NULL CHECK(stage IN ('write','review')), operation_id TEXT NOT NULL, claim_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('claimed','not_started','launch_committed','unknown','committed','discarded')),
    input_digest TEXT, output_digest TEXT, budget_call_id TEXT, created_at INTEGER NOT NULL,
    launched_at INTEGER, finished_at INTEGER,
    PRIMARY KEY(owner_id,operation_id),
    FOREIGN KEY(owner_id,draft_id) REFERENCES operations_draft_jobs(owner_id,draft_id)
  ) STRICT;
  CREATE INDEX operations_draft_jobs_lane ON operations_draft_jobs(owner_id,execution_lane,state,updated_at);
  `,
  executionProtocolMigration,
  pikaMessageMigration,
  operationsResearchHandoffMigration,
  engineeringEditorialHandoffWaitMigration,
  `
  CREATE TABLE secretary_turn_members (
    owner_id TEXT NOT NULL, message_id TEXT NOT NULL, operation_id TEXT NOT NULL,
    position INTEGER NOT NULL, member_count INTEGER NOT NULL, scope_key TEXT NOT NULL, origin TEXT NOT NULL,
    PRIMARY KEY(owner_id,message_id), UNIQUE(owner_id,operation_id,position)
  ) STRICT;
  CREATE TABLE secretary_message_holds (
    owner_id TEXT NOT NULL, message_id TEXT NOT NULL, operation_id TEXT NOT NULL,
    reason TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(owner_id,message_id)
  ) STRICT;
  `,
  `ALTER TABLE operations_draft_jobs ADD COLUMN no_delivery_recovery_operation TEXT;`,
  pikaDelegationMigration,
  pikaMessageQuoteMigration,
  pikaProviderReceiptMigration,
  dshReceiptChecksMigration,
  pikaWebOnlyRelayMigration,
  channelDraftsMigration,
  designWorkMigration,
  discussionMigration,
  workshopMigration,
  workshopReviewMigration,
  // 运营部 (business) runs launched products; projects can now be handed over to it.
  `
  CREATE TABLE project_department_next (
    owner_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    department TEXT CHECK(department IN ('engineering','operations','lab','business')),
    stopped_at INTEGER,
    pause_until INTEGER,
    PRIMARY KEY(owner_id, project_id),
    FOREIGN KEY(owner_id, project_id) REFERENCES projects(owner_id, id)
  ) STRICT;
  INSERT INTO project_department_next SELECT owner_id,project_id,department,stopped_at,pause_until FROM project_department;
  DROP TABLE project_department;
  ALTER TABLE project_department_next RENAME TO project_department;
  CREATE INDEX project_department_pauses ON project_department(pause_until) WHERE pause_until IS NOT NULL;
  `,
  // 运营部 pays for its own meetings, so it can carry a daily call limit like the other departments.
  `
  CREATE TABLE department_call_limits_next (
    owner_id TEXT NOT NULL, department TEXT NOT NULL CHECK(department IN ('secretary','engineering','operations','lab','business')),
    daily_limit INTEGER NOT NULL CHECK(daily_limit >= 0), PRIMARY KEY(owner_id,department)
  ) STRICT;
  INSERT INTO department_call_limits_next SELECT owner_id,department,daily_limit FROM department_call_limits;
  DROP TABLE department_call_limits;
  ALTER TABLE department_call_limits_next RENAME TO department_call_limits;
  `,
  ticketTrashMigration,
  `
  CREATE TABLE operations_draft_rewrites (
    owner_id TEXT NOT NULL,
    draft_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    prior_directory TEXT NOT NULL,
    target_directory TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    request_operation_id TEXT,
    prior_review_rowid INTEGER NOT NULL,
    prior_manuscript_digest TEXT,
    PRIMARY KEY(owner_id,draft_id,revision),
    UNIQUE(owner_id,request_operation_id),
    FOREIGN KEY(owner_id,draft_id) REFERENCES operations_drafts(owner_id,directive_id) ON DELETE CASCADE
  ) STRICT;
  `,
];

export class Storage {
  private constructor(readonly db: DatabaseSync) {}

  static async open(path: string): Promise<Storage> {
    const alreadyExists = path !== ':memory:' && existsSync(path);
    const storage = new Storage(new DatabaseSync(path));
    try {
      const db = storage.db;
      if (recoveryState(db)) throw new Error('Restored Employee database is frozen for reconciliation');
      db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON');
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
      const hasMigrations = tables.some(row => row.name === 'schema_migrations');
      if (!hasMigrations && tables.length) throw new Error('Database is not a Perpetua employee database');
      const readVersions = () => hasMigrations
        ? db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map(row => Number(row.version))
        : [];
      const versions = readVersions();
      if (versions.length > migrations.length || versions.some((version, index) => version !== index + 1)) {
        throw new Error('Unsupported Perpetua schema version');
      }
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
      if (versions.length < migrations.length) {
        if (alreadyExists && hasMigrations) {
          await storage.backupTo(`${path}.before-v${versions.length + 1}.${randomUUID()}`);
        }
        // SQLite table rebuilds keep their original incoming FK names when the
        // parent is replaced. Validate every relation before committing.
        db.exec('PRAGMA foreign_keys=OFF');
        try {
          storage.transaction(() => {
            if (!hasMigrations && db.prepare("SELECT name FROM sqlite_schema WHERE name='schema_migrations'").get()) {
              throw new Error('Database schema changed while opening. Retry.');
            }
            if (readVersions().length !== versions.length) throw new Error('Database schema changed while opening. Retry.');
            const applied = new Set(versions);
            // Employee PR previews used slots 52–53 before main shipped its responsibility-loop migrations.
            const employeePreview = (versions.length === 52 || versions.length === 53) && !tables.some(row => row.name === 'engineering_delivery_attempts')
              && db.prepare("SELECT 1 FROM pragma_table_info('engineering_delivery') WHERE name='employee_id'").get();
            if (employeePreview) {
              for (const version of versions.filter(v => v >= 52)) {
                db.prepare('UPDATE schema_migrations SET version=? WHERE version=?').run(version + 2, version);
                applied.delete(version);
                applied.add(version + 2);
              }
            }
            // The Codex preview numbered its finance migration 38 before the
            // WeChat migrations were integrated. Preserve its rows and timestamp.
            if (versions.length === 38 && tables.some(row => row.name === 'codex_finance_usage_links')
              && !tables.some(row => row.name === 'wechat_read_backfills' || row.name === 'wechat_reach_reports')) {
              db.exec('UPDATE schema_migrations SET version=40 WHERE version=38');
              applied.delete(38);
              applied.add(40);
            }
            for (const [index, sql] of migrations.entries()) {
              if (applied.has(index + 1)) continue;
              // An early same-project-parallel preview created engineering_settings with max_running already in it.
              const presetColumn = sql.includes('ADD COLUMN max_running')
                && db.prepare("SELECT 1 FROM pragma_table_info('engineering_settings') WHERE name='max_running'").get();
              if (!presetColumn) db.exec(sql);
              db.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(index + 1, Date.now());
            }
            // Main's v53 corrects automated completions without a passing check. A preview Owner
            // could also explicitly accept an unchecked delivery. Their persisted review is authoritative.
            if (employeePreview) db.exec(`UPDATE engineering_delivery AS j SET state='done'
              WHERE j.employee_id IS NOT NULL AND j.state='unverified' AND EXISTS (
                SELECT 1 FROM department_reports r WHERE r.owner_id=j.owner_id AND r.project_id=j.project_id
                  AND r.report_id='review-' || j.report_id || CASE WHEN j.attempt=1 THEN '' ELSE '-' || j.attempt END
                  AND json_extract(r.body,'$.kind')='result' AND json_extract(r.body,'$.causationId')=j.report_id)`);
            if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('SQLite migration violated a foreign key');
          });
        } finally {
          db.exec('PRAGMA foreign_keys=ON');
        }
        // A migration that dropped bulk data leaves its pages free inside the file. Give them back to the disk; if that
        // cannot happen now (a reader holds the file, too little disk), the database still opens as it is.
        const pages = Number(db.prepare('PRAGMA page_count').get()!.page_count);
        if (Number(db.prepare('PRAGMA freelist_count').get()!.freelist_count) * 2 > pages && pages > 4096) {
          try { db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* space only */ }
        }
      }
      return storage;
    } catch (error) {
      storage.close();
      throw error;
    }
  }

  transaction<T>(operation: () => T, mode: 'immediate' | 'deferred' = 'immediate'): T {
    this.db.exec(mode === 'immediate' ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async backupTo(path: string): Promise<void> {
    if (existsSync(path)) throw new Error('Backup destination already exists');
    await backup(this.db, path);
  }

  close(): void { this.db.close(); }
}

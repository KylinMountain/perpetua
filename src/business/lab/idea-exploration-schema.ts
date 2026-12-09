/** Bindings and evidence for laboratory work. Task/Dispatch/Reservation remain execution authority. */
export const ideaExplorationMigration = `
ALTER TABLE ideas ADD COLUMN state TEXT NOT NULL DEFAULT 'captured'
  CHECK(state IN ('captured','triaged','proposed','parked','converted','discarded'));
ALTER TABLE ideas ADD COLUMN source_key TEXT;
ALTER TABLE ideas ADD COLUMN source TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(source));
ALTER TABLE ideas ADD COLUMN related_idea_refs TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(related_idea_refs));
ALTER TABLE ideas ADD COLUMN latest_report_id TEXT;
ALTER TABLE ideas ADD COLUMN decision_id TEXT;
ALTER TABLE ideas ADD COLUMN parked_until INTEGER;
ALTER TABLE ideas ADD COLUMN parked_condition TEXT;
ALTER TABLE ideas ADD COLUMN parked_evidence_generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ideas ADD COLUMN evidence_generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ideas ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
UPDATE ideas SET state=CASE WHEN converted_project_id IS NULL THEN 'captured' ELSE 'converted' END,updated_at=created_at;
CREATE UNIQUE INDEX idea_source_identity ON ideas(owner_id,source_key) WHERE source_key IS NOT NULL;
ALTER TABLE goals ADD COLUMN state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('proposed','active','paused','achieved','abandoned'));

CREATE TABLE idea_lab_policies (
  owner_id TEXT NOT NULL,project_id TEXT NOT NULL,weekly_units INTEGER NOT NULL CHECK(weekly_units>0),
  max_concurrent INTEGER NOT NULL CHECK(max_concurrent BETWEEN 1 AND 16),version INTEGER NOT NULL,updated_at INTEGER NOT NULL,
  PRIMARY KEY(owner_id,project_id),FOREIGN KEY(owner_id,project_id) REFERENCES responsibilities(owner_id,project_id)
) STRICT;
CREATE TABLE idea_explorations (
  id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,idea_id TEXT NOT NULL,project_id TEXT NOT NULL,employee_id TEXT NOT NULL,
  reviewer_id TEXT,goal_id TEXT NOT NULL,commitment_id TEXT NOT NULL,work_request_id TEXT NOT NULL,
  idea_version INTEGER NOT NULL,version INTEGER NOT NULL,question TEXT NOT NULL,criteria TEXT NOT NULL,
  spec TEXT NOT NULL CHECK(json_valid(spec)),spec_digest TEXT NOT NULL,employee_snapshot TEXT NOT NULL CHECK(json_valid(employee_snapshot)),
  charter_revision INTEGER NOT NULL,responsibility_generation INTEGER NOT NULL,policy_version INTEGER NOT NULL,
  max_units INTEGER NOT NULL CHECK(max_units>0),max_attempts INTEGER NOT NULL CHECK(max_attempts BETWEEN 1 AND 20),
  deadline INTEGER NOT NULL,review_at INTEGER NOT NULL,created_at INTEGER NOT NULL,
  evidence_generation INTEGER NOT NULL,stopped_at INTEGER,stop_reason TEXT,finished_at INTEGER,
  wait_reason TEXT,retry_at INTEGER,
  UNIQUE(owner_id,idea_id,id),UNIQUE(owner_id,project_id,id),
  FOREIGN KEY(owner_id,idea_id) REFERENCES ideas(owner_id,id),
  FOREIGN KEY(owner_id,employee_id) REFERENCES employees(owner_id,id),
  FOREIGN KEY(owner_id,reviewer_id) REFERENCES employees(owner_id,id),
  FOREIGN KEY(owner_id,project_id,goal_id) REFERENCES goals(owner_id,project_id,id),
  FOREIGN KEY(owner_id,project_id,commitment_id) REFERENCES commitments(owner_id,project_id,id),
  FOREIGN KEY(owner_id,project_id,work_request_id) REFERENCES work_requests(owner_id,project_id,id)
) STRICT;
CREATE UNIQUE INDEX idea_one_active_exploration ON idea_explorations(owner_id,idea_id)
  WHERE stopped_at IS NULL AND finished_at IS NULL;
CREATE TABLE idea_exploration_attempts (
  id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,idea_id TEXT NOT NULL,exploration_id TEXT NOT NULL,
  task_id TEXT NOT NULL UNIQUE,dispatch_id TEXT NOT NULL UNIQUE,employee_id TEXT NOT NULL,
  stage TEXT NOT NULL CHECK(stage IN ('research','review','prototype')),generation INTEGER NOT NULL,attempt INTEGER NOT NULL,
  agent TEXT,started_at INTEGER,finished_at INTEGER,output TEXT,external_ref TEXT,report_id TEXT,
  UNIQUE(exploration_id,stage,attempt),
  FOREIGN KEY(owner_id,idea_id,exploration_id) REFERENCES idea_explorations(owner_id,idea_id,id),
  FOREIGN KEY(task_id) REFERENCES tasks(id),FOREIGN KEY(dispatch_id) REFERENCES dispatches(id),
  FOREIGN KEY(owner_id,employee_id) REFERENCES employees(owner_id,id)
) STRICT;
CREATE TABLE idea_reports (
  id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,idea_id TEXT NOT NULL,exploration_id TEXT NOT NULL,attempt_id TEXT NOT NULL,
  revision INTEGER NOT NULL,idea_version INTEGER NOT NULL,employee_id TEXT NOT NULL,digest TEXT NOT NULL,
  body TEXT NOT NULL CHECK(json_valid(body)),created_at INTEGER NOT NULL,
  UNIQUE(owner_id,idea_id,revision),UNIQUE(attempt_id),
  FOREIGN KEY(owner_id,idea_id,exploration_id) REFERENCES idea_explorations(owner_id,idea_id,id),
  FOREIGN KEY(attempt_id) REFERENCES idea_exploration_attempts(id)
) STRICT;
CREATE TRIGGER idea_report_immutable BEFORE UPDATE ON idea_reports BEGIN SELECT RAISE(ABORT,'idea report immutable'); END;
CREATE TRIGGER idea_report_retained BEFORE DELETE ON idea_reports BEGIN SELECT RAISE(ABORT,'idea report retained'); END;
CREATE TABLE idea_report_reviews (
  report_id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,employee_id TEXT,review_attempt_id TEXT,
  verdict TEXT NOT NULL CHECK(verdict IN ('accepted','failed')),reason TEXT NOT NULL,evidence_digest TEXT NOT NULL,
  evaluation_id TEXT NOT NULL,created_at INTEGER NOT NULL,
  FOREIGN KEY(report_id) REFERENCES idea_reports(id),FOREIGN KEY(evaluation_id) REFERENCES evaluations(id)
) STRICT;
CREATE TABLE idea_evidence_events (
  owner_id TEXT NOT NULL,idea_id TEXT NOT NULL,event_id TEXT NOT NULL,digest TEXT NOT NULL,body TEXT NOT NULL,created_at INTEGER NOT NULL,
  satisfied_condition TEXT,
  PRIMARY KEY(owner_id,event_id),UNIQUE(owner_id,idea_id,digest),FOREIGN KEY(owner_id,idea_id) REFERENCES ideas(owner_id,id)
) STRICT;
CREATE TABLE idea_decisions (
  owner_id TEXT NOT NULL,id TEXT NOT NULL,idea_id TEXT NOT NULL,idea_version INTEGER NOT NULL,digest TEXT NOT NULL,
  action TEXT NOT NULL,payload TEXT NOT NULL CHECK(json_valid(payload)),result TEXT NOT NULL CHECK(json_valid(result)),created_at INTEGER NOT NULL,
  PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,idea_id) REFERENCES ideas(owner_id,id)
) STRICT;
CREATE TABLE idea_execution_reconciliations (
  dispatch_id TEXT PRIMARY KEY,evidence_digest TEXT NOT NULL,process_stopped INTEGER NOT NULL CHECK(process_stopped=1),
  used_units INTEGER NOT NULL CHECK(used_units>=0),created_at INTEGER NOT NULL,FOREIGN KEY(dispatch_id) REFERENCES dispatches(id)
) STRICT;

DROP VIEW commitment_task_bindings;
CREATE VIEW commitment_task_bindings AS
  SELECT owner_id,project_id,commitment_id,task_id FROM commitment_windows WHERE task_id IS NOT NULL
  UNION ALL SELECT owner_id,project_id,commitment_id,task_id FROM measurement_specs WHERE task_id IS NOT NULL
  UNION ALL SELECT c.owner_id,c.project_id,c.id,t.id FROM commitments c JOIN tasks t
    ON t.owner_id=c.owner_id AND t.project_id=c.project_id AND t.goal_id=c.goal_id AND t.goal_version=c.goal_version
  WHERE json_extract(t.criteria,'$.kind') IN ('fixtureValue','dshText') AND json_extract(t.criteria,'$.commitmentId') IS NULL
    AND json_extract(t.criteria,'$.workRequestId') IS NULL
    AND NOT EXISTS (SELECT 1 FROM commitment_windows w WHERE w.owner_id=c.owner_id AND w.project_id=c.project_id AND w.commitment_id=c.id)
    AND NOT EXISTS (SELECT 1 FROM measurement_specs m WHERE m.owner_id=c.owner_id AND m.project_id=c.project_id AND m.commitment_id=c.id)
  UNION ALL SELECT c.owner_id,c.project_id,c.id,t.id FROM commitments c JOIN tasks t
    ON t.owner_id=c.owner_id AND t.project_id=c.project_id AND t.goal_id=c.goal_id AND t.goal_version=c.goal_version
  WHERE json_extract(t.criteria,'$.kind')='ideaExploration' AND json_extract(t.criteria,'$.commitmentId')=c.id;

-- Recovery is guarded by explicit per-dispatch evidence, never by elapsed time alone.
DROP TRIGGER dispatch_state_guard;
CREATE TRIGGER dispatch_state_guard BEFORE UPDATE OF state ON dispatches
WHEN OLD.state<>NEW.state AND NOT (
  (OLD.state='queued' AND NEW.state IN ('claimed','cancelled'))
  OR (OLD.state='claimed' AND NEW.state IN ('queued','running','cancelled'))
  OR (OLD.state='running' AND NEW.state IN ('succeeded','failed','cancelled','unknown'))
  OR (OLD.state='unknown' AND NEW.state='succeeded' AND (
    EXISTS (SELECT 1 FROM fixture_publication_reconciliation WHERE dispatch_id=OLD.id AND evidence_hash IS NOT NULL)
    OR EXISTS (SELECT 1 FROM local_deployment_checks WHERE dispatch_id=OLD.id AND evidence_hash IS NOT NULL)
    OR EXISTS (SELECT 1 FROM idea_execution_reconciliations WHERE dispatch_id=OLD.id AND process_stopped=1)))
  OR (OLD.state='unknown' AND NEW.state IN ('failed','cancelled') AND EXISTS (
    SELECT 1 FROM idea_execution_reconciliations q WHERE q.dispatch_id=OLD.id AND q.process_stopped=1))
) BEGIN SELECT RAISE(ABORT,'invalid dispatch transition'); END;
DROP TRIGGER task_state_guard;
CREATE TRIGGER task_state_guard BEFORE UPDATE OF state ON tasks
WHEN OLD.state<>NEW.state AND NOT (
  (OLD.state='queued' AND NEW.state IN ('running','cancelled'))
  OR (OLD.state='running' AND NEW.state IN ('verifying','failed','cancelled','unknown'))
  OR (OLD.state='verifying' AND NEW.state IN ('accepted','failed'))
  OR (OLD.state='verifying' AND NEW.state='cancelled' AND json_extract(OLD.criteria,'$.kind')='ideaExploration')
  OR (OLD.state='verifying' AND NEW.state='unknown' AND EXISTS (SELECT 1 FROM dispatches d WHERE d.task_id=OLD.id
    AND d.state='succeeded' AND (EXISTS (SELECT 1 FROM fixture_publication_reconciliation q WHERE q.dispatch_id=d.id AND q.evidence_hash IS NULL)
    OR EXISTS (SELECT 1 FROM local_deployment_checks q WHERE q.dispatch_id=d.id AND q.evidence_hash IS NULL))))
  OR (OLD.state='unknown' AND NEW.state='verifying' AND EXISTS (SELECT 1 FROM dispatches d WHERE d.task_id=OLD.id
    AND d.state='succeeded' AND (EXISTS (SELECT 1 FROM fixture_publication_reconciliation q WHERE q.dispatch_id=d.id AND q.evidence_hash IS NOT NULL)
    OR EXISTS (SELECT 1 FROM local_deployment_checks q WHERE q.dispatch_id=d.id AND q.evidence_hash IS NOT NULL)
    OR EXISTS (SELECT 1 FROM idea_execution_reconciliations q WHERE q.dispatch_id=d.id AND q.process_stopped=1))))
  OR (OLD.state='unknown' AND NEW.state IN ('failed','cancelled') AND EXISTS (
    SELECT 1 FROM dispatches d JOIN idea_execution_reconciliations q ON q.dispatch_id=d.id WHERE d.task_id=OLD.id AND q.process_stopped=1))
) BEGIN SELECT RAISE(ABORT,'invalid task transition'); END;
`;

export const secretaryTeamMigration = `
ALTER TABLE work_requests ADD COLUMN recipient_type TEXT CHECK(recipient_type IN ('employee','team'));
ALTER TABLE work_requests ADD COLUMN recipient_id TEXT;
ALTER TABLE work_requests ADD COLUMN lead_employee_id TEXT;
ALTER TABLE work_requests ADD COLUMN commitment_id TEXT;
ALTER TABLE work_requests ADD COLUMN correlation_id TEXT;
ALTER TABLE work_requests ADD COLUMN parent_request_id TEXT;
ALTER TABLE work_requests ADD COLUMN assignment_version INTEGER NOT NULL DEFAULT 1 CHECK(assignment_version>0);

ALTER TABLE department_call_limits RENAME TO department_call_limits_before_lab;
CREATE TABLE department_call_limits (
  owner_id TEXT NOT NULL, department TEXT NOT NULL CHECK(department IN ('secretary','engineering','operations','lab')),
  daily_limit INTEGER NOT NULL CHECK(daily_limit >= 0), PRIMARY KEY(owner_id,department)
) STRICT;
INSERT INTO department_call_limits SELECT * FROM department_call_limits_before_lab;
DROP TABLE department_call_limits_before_lab;

ALTER TABLE secretary_messages ADD COLUMN presented TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(presented));
CREATE TABLE secretary_presentations (
  owner_id TEXT NOT NULL, id TEXT NOT NULL, message_id TEXT NOT NULL,
  kind TEXT NOT NULL, subject_id TEXT NOT NULL, project_id TEXT NOT NULL,
  digest TEXT NOT NULL, body TEXT NOT NULL CHECK(json_valid(body)),
  shown_at INTEGER NOT NULL, consumed_at INTEGER,
  PRIMARY KEY(owner_id,id), UNIQUE(owner_id,message_id,kind,subject_id,digest),
  FOREIGN KEY(owner_id,message_id) REFERENCES secretary_messages(owner_id,id)
) STRICT;
CREATE INDEX secretary_presentations_subject ON secretary_presentations(owner_id,kind,subject_id,shown_at);
CREATE TABLE secretary_tool_receipts (
  owner_id TEXT NOT NULL, operation_id TEXT NOT NULL, message_id TEXT NOT NULL,
  request_digest TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('started','completed')),
  response TEXT CHECK(response IS NULL OR json_valid(response)),
  created_at INTEGER NOT NULL, completed_at INTEGER,
  PRIMARY KEY(owner_id,operation_id),
  FOREIGN KEY(owner_id,message_id) REFERENCES secretary_messages(owner_id,id)
) STRICT;
`;

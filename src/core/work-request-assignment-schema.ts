/** Assignment history belongs to the existing request; no parallel work queue. */
export const workRequestAssignmentMigration = `
CREATE TABLE work_request_assignment_transfers (
  owner_id TEXT NOT NULL, transfer_id TEXT NOT NULL, project_id TEXT NOT NULL, request_id TEXT NOT NULL,
  request_digest TEXT NOT NULL, from_version INTEGER NOT NULL CHECK(from_version>0),
  to_version INTEGER NOT NULL CHECK(to_version=from_version+1),
  from_employee_id TEXT NOT NULL, to_employee_id TEXT NOT NULL,
  recipient_type TEXT NOT NULL CHECK(recipient_type IN ('employee','team')), recipient_id TEXT NOT NULL,
  old_task_id TEXT, reason TEXT NOT NULL,
  from_snapshot TEXT NOT NULL CHECK(json_valid(from_snapshot)), to_snapshot TEXT NOT NULL CHECK(json_valid(to_snapshot)),
  result TEXT NOT NULL CHECK(json_valid(result)), created_at INTEGER NOT NULL,
  PRIMARY KEY(owner_id,transfer_id), UNIQUE(owner_id,project_id,request_id,to_version),
  FOREIGN KEY(owner_id,project_id,request_id) REFERENCES work_requests(owner_id,project_id,id),
  FOREIGN KEY(owner_id,from_employee_id) REFERENCES employees(owner_id,id),
  FOREIGN KEY(owner_id,to_employee_id) REFERENCES employees(owner_id,id),
  FOREIGN KEY(owner_id,project_id,old_task_id) REFERENCES tasks(owner_id,project_id,id)
) STRICT;
CREATE INDEX work_request_assignment_history ON work_request_assignment_transfers(owner_id,project_id,request_id,to_version);
`;

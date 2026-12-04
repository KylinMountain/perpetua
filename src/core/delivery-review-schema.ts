/** Named, version-bound delivery evidence. Kept separate so storage can order migrations. */
export const deliveryReviewMigration = `
  ALTER TABLE engineering_delivery ADD COLUMN operation_id TEXT;
  ALTER TABLE engineering_delivery ADD COLUMN request_digest TEXT;
  ALTER TABLE engineering_delivery ADD COLUMN team_id TEXT;
  ALTER TABLE engineering_delivery ADD COLUMN qa_employee_id TEXT;
  ALTER TABLE engineering_delivery ADD COLUMN qa_snapshot TEXT CHECK(qa_snapshot IS NULL OR json_valid(qa_snapshot));
  ALTER TABLE engineering_delivery ADD COLUMN artifact_digest TEXT;
  ALTER TABLE engineering_delivery ADD COLUMN artifact_exclusions TEXT CHECK(artifact_exclusions IS NULL OR json_valid(artifact_exclusions));
  ALTER TABLE engineering_delivery ADD COLUMN cancel_requested_at INTEGER;
  ALTER TABLE engineering_delivery ADD COLUMN owner_review_required INTEGER NOT NULL DEFAULT 1 CHECK(owner_review_required IN (0,1));
  ALTER TABLE engineering_delivery ADD COLUMN correlation_id TEXT;
  ALTER TABLE engineering_delivery ADD COLUMN parent_request_id TEXT;
  CREATE UNIQUE INDEX engineering_operation ON engineering_delivery(owner_id,operation_id) WHERE operation_id IS NOT NULL;
  CREATE TABLE engineering_qa_requests (
    owner_id TEXT NOT NULL, request_id TEXT NOT NULL, report_id TEXT NOT NULL, attempt INTEGER NOT NULL,
    employee_id TEXT NOT NULL, team_id TEXT, snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
    workspace TEXT NOT NULL, check_path TEXT NOT NULL, check_digest TEXT NOT NULL, artifact_digest TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('queued','running','passed','failed','stale','blocked','draining','cancelled','unknown')),
    context TEXT NOT NULL CHECK(json_valid(context)), evidence TEXT CHECK(evidence IS NULL OR json_valid(evidence)),
    created_at INTEGER NOT NULL, finished_at INTEGER, operation_id TEXT, request_digest TEXT,
    PRIMARY KEY(owner_id,request_id),
    FOREIGN KEY(owner_id,report_id) REFERENCES engineering_delivery(owner_id,report_id),
    FOREIGN KEY(owner_id,employee_id) REFERENCES employees(owner_id,id)
  ) STRICT;
  CREATE UNIQUE INDEX engineering_qa_operation ON engineering_qa_requests(owner_id,operation_id) WHERE operation_id IS NOT NULL;
  CREATE INDEX engineering_qa_assignee ON engineering_qa_requests(owner_id,employee_id,state);
  CREATE TABLE operations_draft_assignments (
    owner_id TEXT NOT NULL, draft_id TEXT NOT NULL, author_employee_id TEXT NOT NULL, reviewer_employee_id TEXT NOT NULL,
    author_snapshot TEXT NOT NULL CHECK(json_valid(author_snapshot)), reviewer_snapshot TEXT NOT NULL CHECK(json_valid(reviewer_snapshot)),
    team_id TEXT, writer_runtime TEXT, cancellation_state TEXT NOT NULL DEFAULT 'none' CHECK(cancellation_state IN ('none','draining','cancelled','unknown')),
    cancel_requested_at INTEGER, exit_confirmed INTEGER NOT NULL DEFAULT 1 CHECK(exit_confirmed IN (0,1)),
    correlation_id TEXT, parent_request_id TEXT,
    PRIMARY KEY(owner_id,draft_id), CHECK(author_employee_id!=reviewer_employee_id),
    FOREIGN KEY(owner_id,draft_id) REFERENCES operations_drafts(owner_id,directive_id),
    FOREIGN KEY(owner_id,author_employee_id) REFERENCES employees(owner_id,id),
    FOREIGN KEY(owner_id,reviewer_employee_id) REFERENCES employees(owner_id,id)
  ) STRICT;
  ALTER TABLE content_reviews ADD COLUMN author_employee_id TEXT;
  ALTER TABLE content_reviews ADD COLUMN reviewer_employee_id TEXT;
  ALTER TABLE content_reviews ADD COLUMN reviewer_snapshot TEXT CHECK(reviewer_snapshot IS NULL OR json_valid(reviewer_snapshot));
  ALTER TABLE content_reviews ADD COLUMN execution_context TEXT CHECK(execution_context IS NULL OR json_valid(execution_context));
  ALTER TABLE content_reviews ADD COLUMN operation_id TEXT;
  ALTER TABLE content_reviews ADD COLUMN request_digest TEXT;
  CREATE UNIQUE INDEX content_review_operation ON content_reviews(owner_id,operation_id) WHERE operation_id IS NOT NULL;
  ALTER TABLE engineering_editorial_handoffs ADD COLUMN source_attempt INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE engineering_editorial_handoffs ADD COLUMN source_digest TEXT;
  ALTER TABLE engineering_editorial_handoffs ADD COLUMN material_state TEXT NOT NULL DEFAULT 'current' CHECK(material_state IN ('current','stale'));
  CREATE TABLE operations_channel_actions (
    owner_id TEXT NOT NULL,action_id TEXT NOT NULL,project_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('topics','upload','followup')),subject_ref TEXT NOT NULL,report_id TEXT,
    employee_id TEXT NOT NULL,employee_snapshot TEXT NOT NULL CHECK(json_valid(employee_snapshot)),
    runtime TEXT NOT NULL,started_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,action_id),FOREIGN KEY(owner_id,project_id) REFERENCES projects(owner_id,id),
    FOREIGN KEY(owner_id,employee_id) REFERENCES employees(owner_id,id)
  ) STRICT;
  CREATE INDEX channel_action_subject ON operations_channel_actions(owner_id,kind,subject_ref,started_at);
`;

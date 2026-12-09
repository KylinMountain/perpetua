/** Immutable owner-approved research evidence. No current-report lookup is allowed to rebind an existing draft. */
export const operationsResearchHandoffMigration = `
CREATE TABLE operations_research_handoffs (
  owner_id TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  ticket_key TEXT NOT NULL,
  report_id TEXT NOT NULL,
  source_digest TEXT NOT NULL CHECK(length(source_digest)=64),
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
  PRIMARY KEY(owner_id,draft_id,ticket_key),
  FOREIGN KEY(owner_id,draft_id) REFERENCES operations_drafts(owner_id,directive_id),
  FOREIGN KEY(report_id) REFERENCES idea_reports(id)
) STRICT;
CREATE TRIGGER operations_research_handoff_immutable BEFORE UPDATE ON operations_research_handoffs
  BEGIN SELECT RAISE(ABORT,'research handoff is immutable'); END;
CREATE TRIGGER operations_research_handoff_retained BEFORE DELETE ON operations_research_handoffs
  BEGIN SELECT RAISE(ABORT,'research handoff is retained'); END;

-- The target public AppID is not a token. Changing a host or account never rewrites outstanding approvals.
CREATE TABLE operations_publish_accounts (
  owner_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  host TEXT NOT NULL,
  account_id TEXT NOT NULL,
  PRIMARY KEY(owner_id,project_id),
  FOREIGN KEY(owner_id,project_id) REFERENCES operations_publish_hosts(owner_id,project_id)
) STRICT;
CREATE TABLE operations_draft_approval_targets (
  owner_id TEXT NOT NULL,
  report_id TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  account_id TEXT,
  PRIMARY KEY(owner_id,report_id),
  FOREIGN KEY(owner_id,report_id) REFERENCES draft_approvals(owner_id,report_id),
  FOREIGN KEY(owner_id,draft_id) REFERENCES operations_drafts(owner_id,directive_id)
) STRICT;
-- Exact callback receipts which can no longer advance the cancelled or replaced local decision.
CREATE TABLE operations_late_upload_receipts (
  owner_id TEXT NOT NULL, draft_id TEXT NOT NULL, report_id TEXT NOT NULL,
  account_id TEXT NOT NULL, media_id TEXT NOT NULL, received_at INTEGER NOT NULL, cause TEXT NOT NULL,
  PRIMARY KEY(owner_id,draft_id,report_id),
  FOREIGN KEY(owner_id,draft_id,report_id) REFERENCES operations_upload_attempts(owner_id,draft_id,report_id)
) STRICT;

-- Record abandoned local candidate paths without keeping a live scope or changing the article pointer.
CREATE TABLE operations_pika_candidate_quarantine (
  owner_id TEXT NOT NULL, operation_id TEXT NOT NULL, path TEXT NOT NULL,
  reason TEXT NOT NULL, terminal_digest TEXT, recorded_at INTEGER NOT NULL,
  PRIMARY KEY(owner_id,operation_id),
  FOREIGN KEY(owner_id,operation_id) REFERENCES operations_pika_attempts(owner_id,operation_id)
) STRICT;

`;

/** Keep the exact archived material chosen by the Owner with the direct draft brief. */
export const operationsMaterialsMigration = `
  ALTER TABLE operations_owner_briefs ADD COLUMN materials TEXT NOT NULL DEFAULT '[]'
    CHECK(json_valid(materials) AND json_type(materials)='array');
`;

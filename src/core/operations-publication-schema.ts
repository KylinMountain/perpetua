// This historical data-only migration remains in its original order in Storage.
export const cancelledPublicationDecisionsMigration = `
  UPDATE department_reports AS r SET superseded_at=(
    SELECT coalesce(a.cancel_requested_at,unixepoch()*1000) FROM operations_publications p
    JOIN operations_draft_assignments a ON a.owner_id=p.owner_id AND a.draft_id=p.draft_id
    WHERE p.owner_id=r.owner_id AND p.project_id=r.project_id AND p.report_id=r.report_id AND a.cancellation_state<>'none'
    LIMIT 1)
  WHERE r.superseded_at IS NULL AND r.department='operations' AND json_extract(r.body,'$.kind')='decision'
    AND EXISTS (SELECT 1 FROM operations_publications p JOIN operations_draft_assignments a
      ON a.owner_id=p.owner_id AND a.draft_id=p.draft_id
      WHERE p.owner_id=r.owner_id AND p.project_id=r.project_id AND p.report_id=r.report_id AND a.cancellation_state<>'none')
    AND NOT EXISTS (SELECT 1 FROM project_directives q WHERE q.owner_id=r.owner_id AND q.source_report_id=r.report_id);
`;

// Keep an owner confirmation tied to the upload it attested, not the mutable draft title/version.
// Earlier confirmations lack that evidence; do not invent it from a later upload.
export const operationsPublicationMigration = `
  ALTER TABLE operations_publications ADD COLUMN uploaded_account_id TEXT;
  ALTER TABLE operations_publication_confirmations ADD COLUMN uploaded_revision INTEGER CHECK(uploaded_revision IS NULL OR uploaded_revision>=0);
  ALTER TABLE operations_publication_confirmations ADD COLUMN media_id TEXT;
  ALTER TABLE operations_publication_confirmations ADD COLUMN account_id TEXT;
`;

// Freeze the exact authorized upload attempt and its optional, owner-attested resolution separately.
export const uploadReconciliationMigration = `
  CREATE TABLE operations_upload_attempts (
    owner_id TEXT NOT NULL, draft_id TEXT NOT NULL, report_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision>=0), digest TEXT NOT NULL, host TEXT NOT NULL,
    expected_account_id TEXT, expected_media_id TEXT, replaced_revision INTEGER, started_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,draft_id,report_id)
  ) STRICT;
  CREATE TABLE operations_upload_reconciliations (
    owner_id TEXT NOT NULL, draft_id TEXT NOT NULL, report_id TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK(outcome IN ('applied','not_applied')),
    body TEXT NOT NULL CHECK(json_valid(body)), recorded_at INTEGER NOT NULL,
    PRIMARY KEY(owner_id,draft_id,report_id)
  ) STRICT;
  CREATE TRIGGER operations_upload_reconciliation_no_update BEFORE UPDATE ON operations_upload_reconciliations
    BEGIN SELECT RAISE(ABORT,'an upload reconciliation receipt is immutable'); END;
  CREATE TRIGGER operations_upload_reconciliation_no_delete BEFORE DELETE ON operations_upload_reconciliations
    BEGIN SELECT RAISE(ABORT,'an upload reconciliation receipt is immutable'); END;
`;

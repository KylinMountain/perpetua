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

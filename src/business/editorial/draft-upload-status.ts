import type { DatabaseSync } from 'node:sqlite';

export type DraftUploadStatus = {
  revision: number;
  state: 'confirmed' | 'reconciled' | 'uploading' | 'unknown' | 'rejected' | 'unverified';
  previousRevision?: number;
};

/** Local evidence, not a live lookup or a claim that the article was published.
 * An update may leave evidence of the previous version on the same row. */
export function draftUploadStatus(db: DatabaseSync, owner: string, draftId: string): DraftUploadStatus | undefined {
  const row = db.prepare(`SELECT j.revision,p.state,p.detail,p.uploaded_revision,p.media_id,p.uploaded_account_id,
      p.uploaded_report_id,p.report_id,a.revision AS attempted,a.expected_account_id
    FROM operations_draft_jobs j
    LEFT JOIN operations_publications p ON p.owner_id=j.owner_id AND p.draft_id=j.draft_id
    LEFT JOIN operations_upload_attempts a ON a.owner_id=p.owner_id AND a.draft_id=p.draft_id
      AND a.report_id=p.uploaded_report_id
    WHERE j.owner_id=? AND j.draft_id=? AND NOT EXISTS (
      SELECT 1 FROM ticket_trash z WHERE z.owner_id=j.owner_id AND z.draft_id=j.draft_id)`).get(owner,draftId);
  if (!row || typeof row.revision !== 'number' || !Number.isSafeInteger(row.revision) || row.revision < 0) return;
  const revision = row.revision;
  const uploaded = row.uploaded_revision;
  const evidence = typeof uploaded === 'number' && Number.isSafeInteger(uploaded) && uploaded >= 0 &&
    [row.uploaded_report_id,row.media_id,row.uploaded_account_id].every(id=>typeof id==='string' && id.trim()) &&
    (row.attempted == null || row.attempted === uploaded) &&
    (row.expected_account_id == null || row.expected_account_id === row.uploaded_account_id);
  if (row.state === 'publishing') return {revision,state:'uploading'};
  if (row.detail === 'upload_outcome_unknown' || row.detail === 'cancelled_upload_outcome_unknown')
    return {revision,state:'unknown'};
  if (row.state === 'published' && evidence && uploaded === revision && row.uploaded_report_id === row.report_id)
    return {revision,state:row.detail === 'upload_reconciled_applied' ? 'reconciled' : 'confirmed'};
  return {revision,state:String(row.detail).includes('draft/update 返回 40007') ? 'rejected' : 'unverified',
    ...(evidence && uploaded < revision ? {previousRevision:uploaded} : {})};
}

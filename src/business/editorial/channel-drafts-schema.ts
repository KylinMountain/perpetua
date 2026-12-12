export const channelDraftsMigration = `
CREATE TABLE operations_channel_drafts (
  owner_id TEXT NOT NULL, draft_id TEXT NOT NULL, platform TEXT NOT NULL,
  attempt_id TEXT PRIMARY KEY, digest TEXT NOT NULL, revision INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending_receipt','saved','owner_verified','not_saved')),
  post_id TEXT, url TEXT, image_warning INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
  FOREIGN KEY(owner_id,draft_id) REFERENCES operations_drafts(owner_id,directive_id)
) STRICT;
CREATE UNIQUE INDEX channel_one_pending ON operations_channel_drafts(owner_id,draft_id,platform) WHERE state='pending_receipt';
CREATE INDEX channel_draft_history ON operations_channel_drafts(owner_id,draft_id,platform,digest);
`;

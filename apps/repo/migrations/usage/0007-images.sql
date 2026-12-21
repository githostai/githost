-- The usage aspect, version 7 (githost/githost#488): the bytes of images this payer or its agents put
-- into comments in others' public repositories, by the repository that holds them. Each repository tells its
-- total, never a change, so hearing it again counts nothing twice. Kept apart from usage_repos, whose
-- repositories are all this payer's own. No row: none.
CREATE TABLE usage_images (
  repo_id INTEGER PRIMARY KEY,
  bytes INTEGER NOT NULL CHECK (bytes > 0)
);
-- Their sum, in storage_bytes already, for a refusal to name.
ALTER TABLE usage ADD COLUMN image_bytes INTEGER NOT NULL DEFAULT 0;

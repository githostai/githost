-- The usage aspect, version 8 (githost/githost#649): each repository tells its total, whole, so a
-- repository's bytes here are the last it told, not a sum of changes. `told_at` is that total's own
-- time (repo.stored_at): one told late, older than it, changes nothing. 0: from before, so the first
-- told replaces it.
ALTER TABLE usage_repos ADD COLUMN told_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_repos DROP COLUMN heard;

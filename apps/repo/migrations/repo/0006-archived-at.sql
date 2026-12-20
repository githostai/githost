-- The repo aspect, version 5: when the repository was archived, which its banner says, as GitHub's
-- does. Null while it isn't archived, and for one archived before this was kept.
ALTER TABLE repo ADD COLUMN archived_at INTEGER;

-- The repo aspect, version 4: when site administrators last heard that this repository's delete for
-- good is still waiting (repo-actor.ts). Null until they have.
ALTER TABLE repo_deletion ADD COLUMN told_at INTEGER;

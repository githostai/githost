-- The repo aspect, version 7: how many of a purged repository's R2 prefixes outside its packs
-- (images, release assets, CI) are emptied, in order (repo-actor.ts, purgeObjectsStep).
ALTER TABLE repo_deletion ADD COLUMN objects_purged INTEGER NOT NULL DEFAULT 0;

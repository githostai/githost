-- Files borrowed within a fork network (githost/githost#601): a fork's row, or a base's for a file a
-- pull request brings, names a key under the other repository's id.

-- Whether a file counts in this repository's storage: not one a fork took from what it was forked
-- from, and one a pull request brought only once that's merged.
ALTER TABLE lfs_objects ADD COLUMN counted INTEGER NOT NULL DEFAULT 1 CHECK (counted IN (0, 1));
-- The pull request that brought it, until that's merged.
ALTER TABLE lfs_objects ADD COLUMN pull INTEGER;
CREATE INDEX lfs_objects_by_pull ON lfs_objects (pull, oid) WHERE pull IS NOT NULL;

-- The repository to ask for it, whose commits named it here; null: whoever pushed it has yet to send it.
ALTER TABLE lfs_missing ADD COLUMN from_id INTEGER;
-- The pull request whose commits alone name it, until that's merged.
ALTER TABLE lfs_missing ADD COLUMN pull INTEGER;
CREATE INDEX lfs_missing_by_from ON lfs_missing (from_id, oid) WHERE from_id IS NOT NULL;
CREATE INDEX lfs_missing_by_pull ON lfs_missing (pull, oid) WHERE pull IS NOT NULL;

-- For a fork: how far it has taken the files of the repository `source_id`, by when each came there.
CREATE TABLE lfs_followed (
  source_id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL
);

-- A key taken again before it was given back is found by it, and kept.
CREATE INDEX lfs_gone_by_key ON lfs_gone (key);

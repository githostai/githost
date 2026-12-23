-- Files shared within a fork network (githost/githost#601): a fork's row, or a base's for a file a
-- pull request brings, names a key under the other repository's id.

-- Whose the file is, for the storage it counts in: `own` counts here; `above` a fork took from what it
-- was forked from, and never does; `pull` came for a pull request, and is `own` once one that names it
-- is merged, or a push here names it.
ALTER TABLE lfs_objects ADD COLUMN standing TEXT NOT NULL DEFAULT 'own'
  CHECK (standing IN ('own', 'above', 'pull'));

-- Each time another repository's commits, taken in here, name a file that isn't this repository's own:
-- a row for each repository and pull request, so nobody's changes what another's says.
CREATE TABLE lfs_named (
  oid TEXT NOT NULL,
  -- The repository the commits came from, which is asked for the file.
  from_id INTEGER NOT NULL,
  -- The pull request they came by; 0 once it's merged, and for commits that came by none.
  pull INTEGER NOT NULL,
  -- As that pointer says.
  bytes INTEGER NOT NULL,
  -- The file isn't here, as far as is known: from_id is still to be asked.
  waiting INTEGER NOT NULL CHECK (waiting IN (0, 1)),
  PRIMARY KEY (oid, from_id, pull)
) WITHOUT ROWID;
CREATE INDEX lfs_named_waiting ON lfs_named (from_id, oid) WHERE waiting = 1;
CREATE INDEX lfs_named_by_pull ON lfs_named (pull, oid) WHERE pull > 0;

-- For a fork: how far it has taken the files of the repository `source_id`, by when each came there.
CREATE TABLE lfs_followed (
  source_id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL
);

-- A key taken again before it was given back is found by it, and kept.
CREATE INDEX lfs_gone_by_key ON lfs_gone (key);

-- The deleted-issues aspect: the issues deleted in their repositories (githost#551) whose title or words
-- a Tenant's rows may hold: its feed, its agents' activity, what merges closed. The rows stay for a
-- restore, and every read of them leaves out what's here (src/tenant/deleted-issues). `purged`: deleted
-- for good, so the rows are cleared too, a page at a time; the mark stays, so what is left of them is
-- still left out.
CREATE TABLE deleted_issues (
  repo_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  purged INTEGER NOT NULL CHECK (purged IN (0, 1)),
  PRIMARY KEY (repo_id, number)
) WITHOUT ROWID;

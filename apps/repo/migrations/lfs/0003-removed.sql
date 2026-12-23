-- Files an administrator removed for good (githost/githost#601): who and when, kept for as long as the
-- repository is, so that whoever misses one is told. One sent again is here again, and keeps its row.
CREATE TABLE lfs_removed (
  oid TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL,
  at INTEGER NOT NULL,
  by_id INTEGER NOT NULL,
  by_owner_id INTEGER
) WITHOUT ROWID;

-- The involved aspect: involvement search's snapshots, one per item, newest kept. involved_fts
-- indexes the title, rowid = involved_id, written beside each row.
CREATE TABLE involved (
  involved_id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  author_id INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE (repo_id, kind, key)
);

CREATE INDEX involved_updated ON involved (updated_at, involved_id);

CREATE VIRTUAL TABLE involved_fts USING fts5(title);

-- The FTS index's pages at 64000 bytes (architect's rule 1): a write rewrites few, large pages
-- instead of many small ones, so each change costs fewer rows.
INSERT INTO involved_fts (involved_fts, rank) VALUES ('pgsz', 64000);

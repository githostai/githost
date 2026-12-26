-- An issue is done once, however it was closed: by a merge (`pull`), by a commit pushed straight to the default branch
-- (`commit_oid`), or by an agent with neither (githost/githost#1114). So the issue is the key, and what closed it may be
-- absent. Only merges were kept before this, so those are all there is to carry over.
CREATE TABLE outcomes_next (
  repo_id INTEGER NOT NULL,
  issue INTEGER NOT NULL,
  pull INTEGER,
  commit_oid TEXT,
  title TEXT NOT NULL,
  closed_at INTEGER NOT NULL,
  PRIMARY KEY (repo_id, issue)
);
INSERT OR IGNORE INTO outcomes_next (repo_id, issue, pull, title, closed_at)
  SELECT repo_id, issue, pull, title, closed_at FROM outcomes ORDER BY closed_at DESC;
DROP TABLE outcomes;
ALTER TABLE outcomes_next RENAME TO outcomes;
-- Home's newest-since read and the 9-day prune, both by when each closed.
CREATE INDEX outcomes_closed ON outcomes (closed_at);

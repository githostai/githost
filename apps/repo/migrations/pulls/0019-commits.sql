-- The pulls aspect, version 19: the commits each merged pull request brought in, so any of them names
-- it (#624), read from git after the merge (pulls-commits.ts).
CREATE TABLE pull_commits (
  oid TEXT NOT NULL,
  number INTEGER NOT NULL,
  PRIMARY KEY (oid, number)
) WITHOUT ROWID;

-- 1 once a merged pull request's commits are kept above, or can't be read. Pull requests merged
-- before this are 0, so the step reads them too.
ALTER TABLE pulls ADD COLUMN commits_kept INTEGER NOT NULL DEFAULT 0;

CREATE INDEX pulls_commits_unkept ON pulls (number) WHERE merged_at IS NOT NULL AND commits_kept = 0;

-- Those pull requests are read from now on, the newest first (priority 1, background). A new object has none.
INSERT INTO actor_queue (type, payload, messageId, priority, scheduled)
  SELECT 'pulls/commits', '{"type":"pulls/commits","walk":null}', 0, 1, 0
  WHERE EXISTS (SELECT 1 FROM pulls WHERE merged_at IS NOT NULL);

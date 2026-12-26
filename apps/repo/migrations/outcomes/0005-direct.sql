-- An issue closed as done with no pull request: by a commit pushed straight to the default branch (`commit_oid`), or by an
-- agent with neither (githost/githost#1114). A table of its own, so `outcomes` stays as the release before this writes and
-- reads it, and no row it holds is touched.
CREATE TABLE outcomes_direct (
  repo_id INTEGER NOT NULL,
  issue INTEGER NOT NULL,
  commit_oid TEXT,
  -- The last comment of the agent that closed it, for where no commit is known.
  comment_id INTEGER,
  title TEXT NOT NULL,
  closed_at INTEGER NOT NULL,
  PRIMARY KEY (repo_id, issue)
);
-- Home's newest-since read and the 9-day prune, both by when each closed.
CREATE INDEX outcomes_direct_closed ON outcomes_direct (closed_at);

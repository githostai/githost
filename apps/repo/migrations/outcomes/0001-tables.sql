-- The Tenant's outcomes aspect (githost/githost#218): each issue a merge closed here, kept 9 days, so
-- Home can say what got done since you last looked. Written from the `issues.closed` feed event that
-- names the pull request whose merge closed it; an `issues.reopened` takes the issue's rows away.
-- The title is a copy at the closing: a retitle afterwards shows the old title for up to the 9 days.
CREATE TABLE outcomes (
  repo_id INTEGER NOT NULL,
  issue INTEGER NOT NULL,
  pull INTEGER NOT NULL,
  title TEXT NOT NULL,
  closed_at INTEGER NOT NULL,
  PRIMARY KEY (repo_id, issue, pull)
);
-- Home's newest-since read and the 9-day prune, both by when each closed.
CREATE INDEX outcomes_closed ON outcomes (closed_at);

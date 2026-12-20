-- Issue dependencies (GitHub's): issue `blocking` blocks issue `blocked`, both in this repository
-- (issues-deps.ts). An issue has at most Issues.MAX_DEPENDENCIES each way.
CREATE TABLE issue_dependencies (
  blocked INTEGER NOT NULL,
  blocking INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (blocked, blocking)
) WITHOUT ROWID;

-- Each side of an issue's dependencies in the order they're listed, the latest linked first (and the
-- other issue's number, highest first, on a tie): read backwards through these, not sorted after
-- (issues-sql.ts selectDependencies, selectDependencyIssues).
CREATE INDEX issue_dependencies_blocked_at ON issue_dependencies (blocked, added_at, blocking);

CREATE INDEX issue_dependencies_blocking_at ON issue_dependencies (blocking, added_at, blocked);

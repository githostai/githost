-- Sub-issues in another repository of the same owner (GitHub's; issues-subs.ts "Across
-- repositories"). Each repository keeps its own end of such a link, and the link is there only
-- while the two ends agree: a write that crashes between them leaves one end, which names nothing,
-- and a removal at either end is complete at once (the other end is told, and drops its own).
-- Neither end keeps anything of the other issue but its repository's id and its number.
--
-- The sub-issue's end: its parent, in repository repo_id. An issue's parent is here
-- (issues.parent) or there, never both.
CREATE TABLE issue_parents_elsewhere (
  number INTEGER PRIMARY KEY,
  repo_id INTEGER NOT NULL,
  parent INTEGER NOT NULL,
  added_at INTEGER NOT NULL
);

-- The parent's end: a sub-issue in repository repo_id. `position` is in the same order as its
-- sub-issues here (issues.sub_position): one list, renumbered 1, 2, … on each change.
CREATE TABLE sub_issues_elsewhere (
  parent INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  position INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (parent, repo_id, number)
) WITHOUT ROWID;

-- Dependencies with an issue in another repository (GitHub's; issues-deps-away.ts). Each repository
-- keeps its own end: `number` here is blocked by (`side` 'blocked_by') or blocks ('blocking') issue
-- `other` of repository `repo_id`. `open` is whether that one is open, as its repository last said
-- (it tells this one on each close and reopen), so this issue's counts (issues.blocked_by_open, …)
-- hold it as they hold a link here, and "Blocked" reads the same for every reader. `other_owner`: the
-- other issue's repository is another owner's, so this end stops when this repository turns private
-- (access-set: a public issue's Blocked mustn't broadcast a private repository's state). Ids and
-- open or closed only, nothing else of the other issue.
CREATE TABLE issue_dependencies_elsewhere (
  number INTEGER NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('blocked_by', 'blocking')),
  repo_id INTEGER NOT NULL,
  other INTEGER NOT NULL,
  open INTEGER NOT NULL,
  other_owner INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (number, side, repo_id, other)
) WITHOUT ROWID;

CREATE INDEX issue_dependencies_elsewhere_other_owner ON issue_dependencies_elsewhere (other_owner)
  WHERE other_owner = 1;

-- The repository last told that an issue or pull request of its is the agent's goal (goal-issue-ops.ts, githost#1131),
-- and the goal's version then: no row once it was told that the goal ended. `repoId` is NULL where there was none to tell.
-- `again` is when to tell it again, where it wasn't kept there, and `refused` how often it wasn't.
CREATE TABLE GoalIssueTold (
  accountId INTEGER PRIMARY KEY NOT NULL,
  repoId INTEGER,
  version INTEGER NOT NULL,
  refused INTEGER NOT NULL,
  again INTEGER
) STRICT;

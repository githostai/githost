-- The repository last told that an issue or pull request of its is the agent's goal (goal-told-ops.ts, githost#1131),
-- and the goal's version then: no row once it was told that the goal ended. `repoId` is NULL where there was none to tell.
CREATE TABLE GoalIssueTold (
  accountId INTEGER PRIMARY KEY NOT NULL,
  repoId INTEGER,
  version INTEGER NOT NULL
) STRICT;

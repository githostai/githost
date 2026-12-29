-- The other agents that wrote to this one by name, and when each last did, until they're told that it stopped
-- (asker-ops.ts, githost#1198). Only at an agent's own object, and at most a few rows: AskerSql.MOST.
CREATE TABLE GoalAsker (
  accountId INTEGER NOT NULL,
  by INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (accountId, by)
) STRICT, WITHOUT ROWID;

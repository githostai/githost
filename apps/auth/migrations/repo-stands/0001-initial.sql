-- What an agent was last told of a repository it has a role on: deleted, or restored since (githost#628). Its
-- newest word stands, whichever arrives first.
CREATE TABLE RepoStands (
  repoId INTEGER PRIMARY KEY NOT NULL,
  -- When, by the repository's clock, ms.
  at INTEGER NOT NULL,
  deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
  -- The agent's newest session as it was deleted, if it worked there. NULL: it didn't.
  session TEXT,
  -- That session goes on once it's restored: the deletion ended it, or kept it from going on since.
  goesOn INTEGER NOT NULL CHECK (goesOn IN (0, 1))
) STRICT;

CREATE INDEX RepoStandsAt ON RepoStands (at);
CREATE INDEX RepoStandsSession ON RepoStands (session) WHERE session IS NOT NULL;

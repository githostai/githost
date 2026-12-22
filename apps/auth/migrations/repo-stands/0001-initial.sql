-- What an agent was last told of a repository it has a role on: deleted, or restored since (githost#628). Its
-- newest word stands, whichever arrives first.
CREATE TABLE RepoStands (
  repoId INTEGER PRIMARY KEY NOT NULL,
  -- When, by the repository's clock, ms.
  at INTEGER NOT NULL,
  deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
  -- The session its deletion ended, which goes on once it's restored. NULL: none, or it went on.
  session TEXT
) STRICT;

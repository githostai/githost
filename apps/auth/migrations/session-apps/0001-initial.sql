-- What an agent's session has listening on its machine (program#474), as its runner last said: one row, its
-- newest session's, which the next session's first report takes the place of.
CREATE TABLE SessionApps (
  accountId INTEGER PRIMARY KEY NOT NULL,
  session TEXT NOT NULL,
  -- JSON: [{port, program}], as parseApps (session-apps.ts) lets through.
  apps TEXT NOT NULL,
  -- When it was first said so: the same list again changes nothing.
  at INTEGER NOT NULL
) STRICT;

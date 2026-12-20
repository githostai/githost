-- At an agent's own object: the model and effort somebody chose for it, in its harness's own words
-- (lib's agent-model.ts). Null: nobody chose, so each start takes its role's file's, else its maker's,
-- else githost's default. Kept from start to start; what a session got is on its own row.
CREATE TABLE ModelChoice (
  accountId INTEGER NOT NULL PRIMARY KEY,
  model TEXT,
  effort TEXT,
  -- Who chose last, and when.
  setBy INTEGER NOT NULL,
  setAt INTEGER NOT NULL
) STRICT;

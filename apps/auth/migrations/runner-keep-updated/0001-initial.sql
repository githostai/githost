-- "Keep it up to date" on a computer's page (githost#1182): a row while it's on, by the person who added the computer,
-- as `turnedOnBy` says. A computer added again has a new id, so it starts off. The row goes when the computer does.
-- `offered` is the version githost last offered it, so each is in its owner's audit log once.
CREATE TABLE RunnerKeepUpdated (
  accountId INTEGER NOT NULL,
  runnerId TEXT NOT NULL,
  turnedOnBy INTEGER NOT NULL,
  turnedOnAt INTEGER NOT NULL,
  offered TEXT,
  PRIMARY KEY (accountId, runnerId)
) STRICT;

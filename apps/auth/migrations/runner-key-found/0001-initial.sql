-- Where a computer's credential was last found leaked (a push, a transcript). githost doesn't end it:
-- that would cut off every agent on the computer. Its page says this until it's removed, when the row
-- goes. `place` and `note` (what became of what held it) are words its owner may read.
CREATE TABLE RunnerKeyFound (
  accountId INTEGER NOT NULL,
  runnerId TEXT NOT NULL,
  at INTEGER NOT NULL,
  place TEXT NOT NULL,
  note TEXT,
  PRIMARY KEY (accountId, runnerId)
) STRICT;

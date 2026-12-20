-- Where a computer's credential was last found leaked (a push, a transcript). githost doesn't end it:
-- that would cut off every agent on the computer. Its page says this until it's removed, when the row
-- goes. `place` is words its owner may read. `kept`: what held it may still be there to read, not only
-- seen and kept out; a finding like that is never replaced by a milder one.
CREATE TABLE RunnerKeyFound (
  accountId INTEGER NOT NULL,
  runnerId TEXT NOT NULL,
  at INTEGER NOT NULL,
  place TEXT NOT NULL,
  kept INTEGER NOT NULL CHECK (kept IN (0, 1)),
  PRIMARY KEY (accountId, runnerId)
) STRICT;

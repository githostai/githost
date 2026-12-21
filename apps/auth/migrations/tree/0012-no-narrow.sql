-- An agent's children were told what a person chose for it, and kept within that. What an agent makes is now
-- given at most what its maker has as it's made, and taking a repository away reaches everyone below there
-- (githost#734), so nothing is told from here.
ALTER TABLE TreeState DROP COLUMN narrowAfter;
ALTER TABLE TreeState DROP COLUMN narrowGen;
ALTER TABLE TreeState DROP COLUMN heardFrom;
ALTER TABLE TreeState DROP COLUMN heardVersion;
ALTER TABLE TreeMove DROP COLUMN "grant";
ALTER TABLE TreeMove DROP COLUMN narrowed;

-- When the agent last used Claude, by the clock of whoever ran it and never ahead of this account's: its home is
-- told with its spend. Null: not since this was kept.
ALTER TABLE SpendTold ADD COLUMN usedAt INTEGER;

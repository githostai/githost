-- What calls to Claude cost is added to one entry for each day, agent, session, goal, rule and model as it
-- comes, in place of an entry a call (src/budget/budget-spend-ops.ts).
-- A spend's entry: when the last call added to it was. NULL: the entry is one call, or money.
ALTER TABLE Ledger ADD COLUMN lastAt INTEGER;
-- The running totals this agent sends the budgets above it that it spends from (JSON, Ledger.Run).
ALTER TABLE SpendTold ADD COLUMN runs TEXT;
-- The ids of the last turns and calls counted (JSON), so one told again counts once.
ALTER TABLE SpendTold ADD COLUMN counted TEXT;
-- What the entries no longer say of its own budget once they're added together (JSON, Ledger.Standing):
-- its pace, since when it's spent, and when it was last funded.
ALTER TABLE SpendTold ADD COLUMN books TEXT;
-- Counts the changes to the ledger, so sums held in memory are known to be the table's.
ALTER TABLE SpendTold ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;

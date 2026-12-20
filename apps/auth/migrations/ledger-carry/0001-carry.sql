-- What a ledger's closed days add up to (src/budget/ledger-sql.ts closeDay), so a wake reads the newest
-- close and the days after it, never the whole ledger (githost/githost#357).
--
-- A day closes once no spend can still come into it (budget-spend-ops.ts closesBefore). Its entries stay in
-- Ledger, where the ledger page reads a closed day from the close before it.
CREATE TABLE LedgerClose (
  accountId INTEGER NOT NULL,
  -- Every entry before this is in it: the end of the day it closed.
  until INTEGER NOT NULL,
  -- The budget's own sums as of then (JSON, Ledger.Carry): its money, its shares and whose its parts are.
  books TEXT NOT NULL,
  PRIMARY KEY (accountId, until)
) STRICT, WITHOUT ROWID;

-- What each agent spent from this budget on the days closed, read by key, never on a wake: by day and model,
-- by model alone (key ''), by session and model, and by goal and by rule (model ''; key '' for none said).
CREATE TABLE LedgerCarried (
  accountId INTEGER NOT NULL,
  agentId INTEGER NOT NULL,
  by TEXT NOT NULL CHECK (by IN ('day', 'model', 'session', 'goal', 'rule')),
  key TEXT NOT NULL,
  model TEXT NOT NULL,
  -- Spent: positive.
  microUsd INTEGER NOT NULL,
  uncached INTEGER NOT NULL,
  cached INTEGER NOT NULL,
  output INTEGER NOT NULL,
  firstAt INTEGER NOT NULL,
  lastAt INTEGER NOT NULL,
  PRIMARY KEY (accountId, agentId, by, key, model)
) STRICT, WITHOUT ROWID;

-- An agent's goals by what they cost, for the few it spent most on (usage-ops.ts getGoals).
CREATE INDEX LedgerCarried_most ON LedgerCarried (accountId, agentId, by, microUsd);

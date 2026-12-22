-- The agent-time aspect's tables (one object is one Tenant, the home of its owner's agents): how long
-- their machines were up on githost and how much CI they set going, as running totals (githost#456).
-- Only that aspect writes them.

-- What everyone spending from one agent's budget used, that agent included.
CREATE TABLE agent_time_budgets (
  budget_id INTEGER PRIMARY KEY,
  machine_ms INTEGER NOT NULL DEFAULT 0 CHECK (machine_ms >= 0),
  ci_seconds INTEGER NOT NULL DEFAULT 0 CHECK (ci_seconds >= 0)
) STRICT;

-- What each agent itself used, by the budget it spent from then. `at`: when it last did, so one that has
-- retired since is still counted to the budget it had.
CREATE TABLE agent_time (
  agent_id INTEGER NOT NULL,
  budget_id INTEGER NOT NULL,
  machine_ms INTEGER NOT NULL DEFAULT 0 CHECK (machine_ms >= 0),
  ci_seconds INTEGER NOT NULL DEFAULT 0 CHECK (ci_seconds >= 0),
  at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, budget_id)
) STRICT, WITHOUT ROWID;

-- When counting began, where there were agents already: what they used before isn't in the totals. No
-- row: everything is.
CREATE TABLE agent_time_since (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  at INTEGER NOT NULL
) STRICT;
INSERT INTO agent_time_since (k, at)
SELECT 1, CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE EXISTS (SELECT 1 FROM agent_listing);

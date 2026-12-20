-- The owner's team: what's left of the budgets its agents hold, how many have a budget, how many at
-- the top have none, and when counting began.
CREATE TABLE agent_spend_total (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  left INTEGER NOT NULL DEFAULT 0,
  limited INTEGER NOT NULL DEFAULT 0,
  unlimited INTEGER NOT NULL DEFAULT 0,
  since INTEGER,
  -- The owner's whole team, the same way, beside its money.
  through INTEGER,
  quarters TEXT
) STRICT;

INSERT INTO agent_spend_total (id) VALUES (1);

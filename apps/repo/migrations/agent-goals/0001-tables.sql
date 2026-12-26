-- The issue or pull request here that's an agent's goal, told by the agent's account as one is set and as it ends
-- (goals-ops.ts, githost#1131): who set it, so their words there wake the agent. `number` is NULL once it has ended,
-- with `at` kept, so a telling that comes late changes nothing. Nothing to fill: goals set before this are told as
-- they next change.
CREATE TABLE agent_goals (
  agent_id INTEGER PRIMARY KEY NOT NULL,
  owner_id INTEGER NOT NULL,
  number INTEGER,
  set_by INTEGER,
  -- The person above whoever set it, where that's an agent.
  set_by_person INTEGER,
  -- When the agent's account told it, by that account's clock.
  at INTEGER NOT NULL
);

CREATE INDEX agent_goals_on ON agent_goals (number, at) WHERE number IS NOT NULL;

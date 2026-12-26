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

-- Whose words wake the agent: its own person's, whoever's set the goal, and that one's person's. An index for each, so
-- a comment reads only the writer's own, however many others have the issue as their goal.
CREATE INDEX agent_goals_owner ON agent_goals (number, owner_id, at) WHERE number IS NOT NULL;
CREATE INDEX agent_goals_setter ON agent_goals (number, set_by, at) WHERE number IS NOT NULL;
CREATE INDEX agent_goals_person ON agent_goals (number, set_by_person, at) WHERE set_by_person IS NOT NULL AND number IS NOT NULL;

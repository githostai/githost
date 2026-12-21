-- Who gave a person's secret to an agent: one row for each giving, so an agent given it twice keeps it by the
-- other when one is taken back (githost#159). `giver_id` is the agent that gave it as it made this one, or 0 for
-- the person. Taking it from an agent takes what that agent gave, at every depth (codespaces-sql.ts takeFrom).
-- What was here before was all given by the person.
CREATE TABLE codespaces_agent_givings (
  -- Removed with its secret, in the same transaction (codespaces-sql.ts deleteSecret).
  name TEXT NOT NULL,
  agent_id INTEGER NOT NULL,
  giver_id INTEGER NOT NULL,
  PRIMARY KEY (name, agent_id, giver_id)
) WITHOUT ROWID;

INSERT INTO codespaces_agent_givings (name, agent_id, giver_id)
SELECT name, agent_id, 0 FROM codespaces_selected_agents;

DROP TABLE codespaces_selected_agents;

-- "What did this agent give": a person's own givings are never looked up by giver, and have no entry.
CREATE INDEX codespaces_agent_givings_giver ON codespaces_agent_givings (name, giver_id) WHERE giver_id <> 0;

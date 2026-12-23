-- When each agent was last at work in this repository (src/acted/, githost/githost#907): one row an agent, moved
-- on when it does something here or spends on an issue here, at most once an hour. Whoever reads an issue is told
-- when an agent it's assigned to has been quiet for days.
--
-- It starts empty: only a read of the whole event log would say what agents did before it, and everybody waiting on
-- the repository would wait on that. An agent with no row here has nothing said of it.
CREATE TABLE agent_acted (
  agent_id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL
);

-- Those quiet since a time, for the list of issues assigned to them.
CREATE INDEX agent_acted_at ON agent_acted (at, agent_id);

-- When each agent was last at work in this repository (src/acted/, githost/githost#907): one row an agent, moved
-- on when it does something here or spends on an issue here, at most once an hour. Whoever reads an issue is told when an agent it's
-- assigned to has been quiet for days.
CREATE TABLE agent_acted (
  agent_id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL
);

-- Those quiet since a time, for the list of issues assigned to them.
CREATE INDEX agent_acted_at ON agent_acted (at, agent_id);

-- What the log here already says, by each agent's newest event: found by its number, since a row's time comes
-- after its payload, which can be long. An agent's id is at least 2^30 (directory/read.ts AGENT_IDS).
INSERT INTO agent_acted (agent_id, at)
  SELECT e.actor_id, e.at
  FROM (SELECT max(seq) AS seq FROM repo_events WHERE actor_id >= 1073741824 GROUP BY actor_id) m
  JOIN repo_events e ON e.seq = m.seq;

-- And its newest status kept here, where that's later.
INSERT INTO agent_acted (agent_id, at)
  SELECT agent_id, max(at) FROM said WHERE true GROUP BY agent_id
  ON CONFLICT (agent_id) DO UPDATE SET at = max(at, excluded.at);

-- And when it last spent on an issue here ("#12"), which is work too, though it may have written nothing.
INSERT INTO agent_acted (agent_id, at)
  SELECT agent_id, max(at) FROM costs WHERE subject LIKE '#%' GROUP BY agent_id
  ON CONFLICT (agent_id) DO UPDATE SET at = max(at, excluded.at);

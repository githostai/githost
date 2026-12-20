-- One row per incident: the agents stopped by one cause about one thing, moved by one as an agent
-- goes in or out, in the same transaction as its row; gone at none.
CREATE TABLE agent_incident (
  cause TEXT NOT NULL,
  about TEXT NOT NULL,
  -- When the first of them stopped, and the latest time any of them heard it ends.
  since INTEGER NOT NULL,
  until INTEGER,
  agents INTEGER NOT NULL CHECK (agents > 0),
  PRIMARY KEY (cause, about)
) STRICT, WITHOUT ROWID;

CREATE INDEX agent_incident_most ON agent_incident (agents DESC, since);

-- How many incidents there are, and how many agents they stopped.
CREATE TABLE agent_incident_total (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  incidents INTEGER NOT NULL DEFAULT 0 CHECK (incidents >= 0),
  agents INTEGER NOT NULL DEFAULT 0 CHECK (agents >= 0)
) STRICT;

INSERT INTO agent_incident_total (id) VALUES (1);

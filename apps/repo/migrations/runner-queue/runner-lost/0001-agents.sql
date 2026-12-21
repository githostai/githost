-- The agents a computer's going stopped, by when it left (link/lost, githost#229): each one's maker got a
-- line saying it went offline. When the computer is back, each is told (link/back), so the line says it's
-- back online, and its rows go.
CREATE TABLE link_lost (
  left_at INTEGER NOT NULL,
  agent_id INTEGER NOT NULL,
  PRIMARY KEY (left_at, agent_id)
) STRICT;

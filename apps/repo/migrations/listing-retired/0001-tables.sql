-- The retired agents that said something, by when each last spoke: GET /agents/listing?sort=status reads
-- this beside the live ones, so what an agent last said stays where its team reads it. Who the agent is
-- (accounts) and its words (status) are kept where they were; this is their order alone.
--
-- A row is written as the agent retires, again when one of its statuses is removed, and goes with its
-- account.
CREATE TABLE agent_retired (
  account_id INTEGER PRIMARY KEY,
  -- Its newest status that hasn't been removed (status.seq), and when it said it.
  status_id INTEGER NOT NULL,
  said_at INTEGER NOT NULL
) STRICT;

CREATE INDEX agent_retired_said ON agent_retired (said_at, account_id, status_id);

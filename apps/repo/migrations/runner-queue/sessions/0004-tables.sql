-- The queue's view of the sessions on its runner, and the agents' folders the runner last
-- reported.
CREATE TABLE sessions (
  session_id TEXT PRIMARY KEY,
  agent_id INTEGER NOT NULL,
  agent_login TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('starting', 'running', 'asleep', 'stopping', 'ended')),
  native_id TEXT,
  since INTEGER NOT NULL,
  why TEXT,
  -- How many times in a row the session's container stopped in the middle of its work. Zero once
  -- it goes to sleep by itself.
  cuts INTEGER NOT NULL DEFAULT 0,
  -- How many times in a row the session went to sleep on its owner's Claude usage limit. Zero once it
  -- goes to sleep for anything else; at LIMIT_WAITS_MAX its maker hears it's still waiting, and the
  -- waits end.
  limit_waits INTEGER NOT NULL DEFAULT 0,
  -- The session's Remote Control link (https://claude.ai/code/…) as its runner last said it; null
  -- while it has none. A report that says the same link again tells nobody.
  remote_control_url TEXT,
  -- What the session's newest answer really ran on, as its runner last said it (lib's agent-model.ts
  -- RanOn, as JSON); null until a turn says. A report that says the same again tells nobody.
  ran TEXT
);

CREATE INDEX sessions_live ON sessions (since) WHERE state != 'ended';

CREATE INDEX sessions_ended ON sessions (since) WHERE state = 'ended';

-- Folders are the runner's, named by the agent's login as the runner reports them.
CREATE TABLE folders (
  agent_login TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL,
  at INTEGER NOT NULL
);

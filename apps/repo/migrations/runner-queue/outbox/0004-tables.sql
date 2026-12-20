-- Session moves on their way to each agent's Account, through githost-session-moved. seq
-- increases, so it increases per session too: Account applies a move only past the last seq it
-- applied for that session.
CREATE TABLE outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session TEXT NOT NULL,
  agent_id INTEGER NOT NULL,
  state TEXT NOT NULL,
  why TEXT,
  native_id TEXT,
  workdir TEXT,
  kept TEXT,
  -- A move to asleep on its owner's Claude limit: when that resets (ms). Null otherwise.
  until INTEGER,
  -- The session's Remote Control link as of the move; null without one.
  remote_control_url TEXT,
  -- One cause many moves share (a runner's report ending several sessions at once), told to auth so
  -- their makers hear it as one line (program#393 journey 6); null for a move of its own.
  incident TEXT,
  ran TEXT
);

-- The send's mark: set while an outbox/send message is queued, so a burst of moves queues one.
CREATE TABLE outbox_state (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  send_queued INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);

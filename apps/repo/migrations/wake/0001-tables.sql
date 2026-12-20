-- The wake aspect: when the agent last listened (took_at: a channel opened or closed), the last
-- wake said and how often, the causes it named, and whether a "took" waits to be sent.
CREATE TABLE wake (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  took_at INTEGER,
  sent_at INTEGER,
  tries INTEGER NOT NULL DEFAULT 0,
  said TEXT,
  took_pending INTEGER NOT NULL DEFAULT 0,
  -- Whether auth was told nothing listens for the agent any more (wake-ops.ts, "gone"): null while it
  -- hasn't been since the last listen, when it was, or 0 where the session's runner said it slept,
  -- which auth knows already.
  gone_at INTEGER
);

-- wake/judge's mark.
CREATE TABLE wake_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  judge_at INTEGER,
  pending INTEGER NOT NULL DEFAULT 0
);

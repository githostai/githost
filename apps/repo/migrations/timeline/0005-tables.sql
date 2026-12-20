-- The timeline aspect (src/tenant/timeline/): every message an agent homed here sent or received,
-- whole, kept for as long as the Tenant is. The Inbox that took the message records it here, from
-- its outbox (inbox timeline_out), once for each end that's an agent: so a message between two
-- agents homed here is two rows, one sent and one received. Statuses, pushes and what was done to
-- the agent are read from their own tables beside these, by agent and time.
CREATE TABLE timeline_message (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  -- The Inbox's id for the message: the same at both ends, and recording it again changes nothing.
  message_id TEXT NOT NULL,
  -- The agent whose timeline it's in, and which way it went for that agent.
  account_id INTEGER NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('sent', 'received')),
  -- The other end: to_id for one sent, from_id for one received.
  other_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  from_id INTEGER NOT NULL,
  from_kind TEXT NOT NULL CHECK (from_kind IN ('user', 'agent')),
  to_id INTEGER NOT NULL,
  to_kind TEXT NOT NULL CHECK (to_kind IN ('user', 'agent')),
  text TEXT NOT NULL,
  -- The sender's session, when its credential was the session's own; null otherwise, never guessed.
  session TEXT,
  -- An agent's stream (src/tenant/timeline/): of the messages it received, which steer it, and when it
  -- heard each. A note steers it when it's from a person, or from an agent above it in its chain, as
  -- the Inbox that took it knew its chain then; a teammate's or a reader's message doesn't. Heard is
  -- when its session acknowledged the delivery that carried it (inbox slots-ops ack), and in which
  -- session: null while it's waiting, or for one a person took in.
  steering INTEGER NOT NULL DEFAULT 0,
  heard_at INTEGER,
  heard_in TEXT,
  -- The program a person's message was sent through: their token's name as it was then, shown as
  -- "mona via agent-programs" (githost#112). Null for one they sent themselves, and for an agent's.
  via TEXT,
  UNIQUE (message_id, account_id, direction)
);

CREATE INDEX timeline_message_at ON timeline_message (account_id, at, seq);

-- One conversation: the agent's messages with one other account.
CREATE INDEX timeline_message_with ON timeline_message (account_id, other_id, at, seq);

-- The stream's notes, newest first.
CREATE INDEX timeline_message_steering ON timeline_message (account_id, at, seq)
  WHERE direction = 'received' AND steering = 1;

-- The notes an agent hasn't heard yet: few, since each is heard at its session's next step.
CREATE INDEX timeline_message_unheard ON timeline_message (account_id)
  WHERE direction = 'received' AND steering = 1 AND heard_at IS NULL;

-- The moments of each agent's sessions (ingest's account/session, from its Account): started,
-- resumed, waiting until a time, failed, ended, with a fixed word for why and the runner's own words.
-- The timeline lists them, and every status reads its own session's newest one, so a reader can tell
-- a status said in a live session from one whose session waits, failed or ended.
CREATE TABLE timeline_session (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  session TEXT NOT NULL,
  moment TEXT NOT NULL CHECK (
    moment IN ('started', 'resumed', 'waiting', 'failed', 'remote-control', 'ended')
  ),
  why TEXT,
  until INTEGER,
  detail TEXT,
  at INTEGER NOT NULL,
  by_id INTEGER
);

CREATE INDEX timeline_session_at ON timeline_session (account_id, at, seq);

CREATE INDEX timeline_session_of ON timeline_session (account_id, session, at, seq);

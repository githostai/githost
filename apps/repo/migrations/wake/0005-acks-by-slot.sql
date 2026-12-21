-- An end's reads and writes stay bounded (githost#279). Each slot keeps only its last acknowledgment by
-- a session, so the rows live as long as the slot (retention drops them with it), and an end seeks only
-- what its session acknowledged after it. What 0004 kept is at most a few hours of acknowledgments,
-- which only an end still to come would read: dropping them puts back nothing those ends would have.
DROP TABLE session_acks;
CREATE TABLE session_acks (
  key TEXT PRIMARY KEY,
  session TEXT NOT NULL,
  at INTEGER NOT NULL,
  fired TEXT NOT NULL,
  before TEXT NOT NULL
) STRICT, WITHOUT ROWID;
CREATE INDEX session_acks_session ON session_acks (session, at);
-- Ended sessions go a day on, a few at a time, by when they ended.
CREATE INDEX ended_sessions_at ON ended_sessions (at);

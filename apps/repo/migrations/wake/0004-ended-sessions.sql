-- Sessions of the agent that ended (githost#279): what their credential says from then on takes or
-- acknowledges nothing here. Kept a day, past any credential a session still holds as it stops.
CREATE TABLE ended_sessions (
  session TEXT PRIMARY KEY,
  at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

-- What each of the agent's sessions acknowledged, and what its slot was before, so an end heard after
-- an acknowledgment can put back what the ended session took in (githost#279). Its rows go when that
-- session's end is heard, or after a day.
CREATE TABLE session_acks (
  session TEXT NOT NULL,
  key TEXT NOT NULL,
  at INTEGER NOT NULL,
  fired TEXT NOT NULL,
  before TEXT NOT NULL,
  PRIMARY KEY (session, key)
) STRICT, WITHOUT ROWID;

-- A slot put back from an ended session: its next delivery says it was handed to one first.
CREATE TABLE put_back (
  key TEXT PRIMARY KEY,
  ended_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

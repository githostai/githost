CREATE TABLE watches (
  repo_id INTEGER NOT NULL,
  watch_id TEXT NOT NULL,
  ref TEXT,
  paths TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_rang_at INTEGER,
  -- The principal's copy of a watch that answers once: what it waits on (`run/41`), why in their own
  -- words, and when it ends unanswered. All null for a watch on paths.
  thing TEXT,
  why TEXT,
  expires_at INTEGER,
  PRIMARY KEY (repo_id, watch_id)
) WITHOUT ROWID;

-- The watches that answer once, newest first: whether the principal waits on one is asked at each of
-- an agent's turns' ends (GET /watches/waiting), so it reads these rows alone, however many it has.
CREATE INDEX watches_once ON watches (updated_at) WHERE thing IS NOT NULL;

-- A `container` runner's boot, while a job waits for it. One row: whether a boot/ask message is
-- queued, since when a job has waited with nobody asking for work, how many times the container was
-- asked for meanwhile, and the last refusal.
CREATE TABLE boot (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  ask_queued INTEGER NOT NULL DEFAULT 0,
  since INTEGER,
  asks INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  -- Until when a `container` runner holds a place among its owner's agents running at once (the
  -- Tenant's places, kind "session"); null when it holds none. Taken before it boots for a session,
  -- renewed by its reports, given back as it ends.
  place_until INTEGER
);

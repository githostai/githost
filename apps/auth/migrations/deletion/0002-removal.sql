-- Removing for good what a deleted organization held, once nobody can restore it (deletion-end.ts,
-- githost/githost#862). A row for each part that has begun; each goes on by itself.
CREATE TABLE OrgRemovalPart (
  part TEXT PRIMARY KEY NOT NULL,
  -- The last one of its list told, this time through; 0 at the start of each time.
  after INTEGER NOT NULL DEFAULT 0,
  -- How many times through its list so far, which sets the wait before the next.
  rounds INTEGER NOT NULL DEFAULT 0,
  startedAt INTEGER NOT NULL,
  -- When nothing of it was left.
  doneAt INTEGER
) STRICT;

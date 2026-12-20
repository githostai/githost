-- When this month's limit was first seen reached, ms; null while it isn't. Raising the limit clears it.
ALTER TABLE machine_months ADD COLUMN reached_at INTEGER;

-- The runners whose agents wait on the limit, to be told when it's raised or the month turns. refused
-- counts the times it was refused, so one refused again while it's being told goes on waiting.
CREATE TABLE machine_waits (
  runner_id TEXT PRIMARY KEY,
  refused INTEGER NOT NULL
) WITHOUT ROWID;

-- The highest level its people were told of this month, 80 or 100 percent; 0 for neither.
ALTER TABLE machine_months ADD COLUMN noticed INTEGER NOT NULL DEFAULT 0;

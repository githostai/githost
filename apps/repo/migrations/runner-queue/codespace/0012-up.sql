-- When its githostd first asked for work since its machine last came up, ms; null while it's down, or
-- until one that was up as this came next asks. The ends that
-- waited for that count their time from it (jobs-ops.ts).
ALTER TABLE codespace ADD COLUMN up_at INTEGER;

-- A step its session fell asleep on can still be answered, and its yes waits for the same step on the same computer
-- (githost/githost#1004). `same` is Permission's; `runner` is the computer's own id, never its name. Null for one asked
-- before this, or where neither can be told: that one isn't kept.
ALTER TABLE Question ADD COLUMN same TEXT;
ALTER TABLE Question ADD COLUMN runner TEXT;

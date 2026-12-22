-- How many sessions are running on it, as its RunnerQueue last told it (runner/said); null: it hasn't said. Those
-- asleep there take no room, and RunnerPlacement, which counts them too, can't tell them apart.
ALTER TABLE Runner ADD COLUMN running INTEGER;

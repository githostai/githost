-- What a computer says of itself, as its RunnerQueue last told it (runner/said), for where one is picked:
-- whether Claude Code is signed in there (null: it hasn't said), what stands on it, a JSON list of
-- sentences, and when that was told (ms). Written once each time any of it changes.
ALTER TABLE Runner ADD COLUMN claudeSignedIn INTEGER CHECK (claudeSignedIn IN (0, 1));
ALTER TABLE Runner ADD COLUMN conditions TEXT;
ALTER TABLE Runner ADD COLUMN saidAt INTEGER;

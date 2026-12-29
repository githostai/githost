-- The githost-runner installed on a computer, as its RunnerQueue last told it (runner/said), for the list of computers
-- and Home, which say when a newer one is out (githost#1177). Null: it hasn't said, or an older githost told it.
ALTER TABLE Runner ADD COLUMN version TEXT;

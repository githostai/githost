-- How many of its places are taken, as its RunnerQueue last told it (runner/said): by agents running there, and by
-- those starting or waking there. Null: it hasn't said. An agent asleep there takes none, which RunnerPlacement
-- can't tell.
ALTER TABLE Runner ADD COLUMN taken INTEGER;

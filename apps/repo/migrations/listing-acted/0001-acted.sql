-- When it last did something that its Account told of, whatever it left on githost: a turn of its beginning or
-- ending, or Claude used (account/run, account/spend). Null: not told since this was kept.
ALTER TABLE agent_listing ADD COLUMN acted_at INTEGER;

-- One between turns or asleep now tells nothing more until it next works: the end of its turn, or when it fell
-- asleep, is the latest the row knows.
UPDATE agent_listing SET acted_at = CASE run_state WHEN 'running' THEN run_resting ELSE run_since END
WHERE (run_state = 'running' AND run_resting IS NOT NULL) OR run_state = 'asleep';

-- Between turns, what it waits on and what it started that still runs, as its Account told (account/run's `rests`),
-- in JSON. Null where that isn't known, and while it isn't between turns.
ALTER TABLE agent_listing ADD COLUMN run_rests TEXT;

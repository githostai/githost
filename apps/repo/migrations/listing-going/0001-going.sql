-- Between turns, whether something it started still runs, as its Account told (account/run's `going`): 1 or 0.
-- Null where that isn't known, and while it isn't between turns.
ALTER TABLE agent_listing ADD COLUMN run_going INTEGER;

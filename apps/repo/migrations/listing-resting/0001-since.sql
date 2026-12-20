-- Since when its running session has been between turns, as its Account told (account/run's `resting`):
-- a list says it's done for now. Null while it's in a turn, or isn't running.
ALTER TABLE agent_listing ADD COLUMN run_resting INTEGER;

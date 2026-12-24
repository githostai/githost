-- 1: where an agent is asleep in a window on somebody's own computer, which githost can't open, as its Account told
-- (account/run's `window`): whose computer and its name, as JSON; null where it isn't, and in a row not told since.
ALTER TABLE agent_listing ADD COLUMN run_window TEXT;

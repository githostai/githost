-- The computer an agent sleeps on for being offline alone, by name, and since when, as its Account told
-- (account/run's `offline`, githost/githost#944): it goes on when the computer is back, so a list says it waits
-- and not that it stopped. Null otherwise.
ALTER TABLE agent_listing ADD COLUMN run_offline TEXT;
ALTER TABLE agent_listing ADD COLUMN run_offline_since INTEGER;

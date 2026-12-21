-- Why an agent's run isn't working, as its Account told (account/run's `cause`): a key of lib's causes
-- table. With no live session, why its newest ended; asleep, why its last wake was refused. Null otherwise.
ALTER TABLE agent_listing ADD COLUMN run_cause TEXT;
-- With no live session: its newest ended session, the run that ended (account/run's `last`).
ALTER TABLE agent_listing ADD COLUMN run_last TEXT;

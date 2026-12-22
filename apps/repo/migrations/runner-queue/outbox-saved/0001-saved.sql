-- With a retire's end in a codespace: 1 when all of the agent's work was saved, 0 when some of it is still only on
-- the codespace's disk. Null for any other move.
ALTER TABLE outbox ADD COLUMN saved INTEGER;

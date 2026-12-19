-- The queue joins a facts/write to the one waiting (queue-sql.ts ensure), so nothing else says one is.
ALTER TABLE facts_state DROP COLUMN queued;

-- With a retire's end in a codespace: what became of the agent's work there (inbound.ts's RetiredWork). Null for any
-- other move.
ALTER TABLE outbox ADD COLUMN work TEXT;

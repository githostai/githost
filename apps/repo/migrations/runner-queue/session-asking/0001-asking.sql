-- The question Claude Code has open in a session (packages/lib/src/session-asking.ts), as JSON, as its runner
-- last said it, and as each move told to its agent's Account had it. Null: none, or its runner can't say.
ALTER TABLE sessions ADD COLUMN asking TEXT;
ALTER TABLE outbox ADD COLUMN asking TEXT;

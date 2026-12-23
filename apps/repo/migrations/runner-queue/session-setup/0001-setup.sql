-- How the setup its repository asks for went on the session's machine (packages/lib/src/session-setup.ts), as
-- JSON, as its runner last said it, and as each move told to its agent's Account had it. Null: nothing to say.
ALTER TABLE sessions ADD COLUMN setup TEXT;
ALTER TABLE outbox ADD COLUMN setup TEXT;

-- How a running session's last turn ended, where Claude refused it (packages/lib/src/session-failed-turn.ts), as
-- JSON, as its runner last said it, and as each move told to its agent's Account had it. Null: nothing said.
ALTER TABLE sessions ADD COLUMN failed_turn TEXT;
ALTER TABLE outbox ADD COLUMN failed_turn TEXT;

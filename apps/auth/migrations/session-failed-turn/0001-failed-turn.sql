-- How a running session's last turn ended, where Claude refused it (packages/lib/src/session-failed-turn.ts), as
-- JSON, as its runner last said it, until its next turn begins. Null: it wasn't refused, or its runner doesn't say.
ALTER TABLE Session ADD COLUMN failedTurn TEXT;

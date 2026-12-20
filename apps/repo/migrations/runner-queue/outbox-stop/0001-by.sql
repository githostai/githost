-- RunnerQueue aspect "outbox-stop" v1, on the outbox aspect's table: a move to stopping that a person asked
-- of the runner itself (its owner stopping every session on it, githost#245) says who (`by_id`), so the
-- agent's Account records who stopped it, as it does a stop asked of the agent. Null for any other move.
ALTER TABLE outbox ADD COLUMN by_id INTEGER;

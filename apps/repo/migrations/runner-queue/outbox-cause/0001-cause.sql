-- RunnerQueue aspect "outbox-cause" v1, on the outbox aspect's table: the move's cause, a key of lib's
-- causes table, told to the agent's Account beside its words. Null where none was said.
ALTER TABLE outbox ADD COLUMN cause TEXT;

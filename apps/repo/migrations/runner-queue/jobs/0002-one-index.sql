-- A runner has few jobs open at once, so one index finds them all, and what's asked of one agent's or one
-- session's is looked for among them. Done jobs go by seq, the table's own order, as more are asked for.
DROP INDEX jobs_open_agent;
DROP INDEX jobs_open_session;
DROP INDEX jobs_done;

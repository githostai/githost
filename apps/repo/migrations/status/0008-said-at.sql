-- The status aspect, version 8: what an agent said at one moment, found by one seek. Removing a
-- status from a repository a restore brought back finds it by who said it and when
-- (status-sql.ts selectSaidAt): status_agent would read every status the agent said since.
CREATE INDEX status_said_at ON status (agent_id, at);

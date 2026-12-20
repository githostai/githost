-- The session's Remote Control link as of the move, as sessions.remote_control_link keeps it.
ALTER TABLE outbox ADD COLUMN remote_control_link TEXT;

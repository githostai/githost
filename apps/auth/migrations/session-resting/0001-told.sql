-- Since when the agent's home was told its running session is between turns (session/resting): that
-- turn's end. Null while it hasn't been told, and again once a turn starts or the session's state moves.
ALTER TABLE SessionState ADD COLUMN restingSince INTEGER;

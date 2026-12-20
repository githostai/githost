-- An agent's compact state is read from its sessions, not kept beside them: a move writes the
-- session's row alone. Nothing to carry: every value was a copy of what the sessions hold.
ALTER TABLE SessionState DROP COLUMN state;
ALTER TABLE SessionState DROP COLUMN since;
ALTER TABLE SessionState DROP COLUMN session;

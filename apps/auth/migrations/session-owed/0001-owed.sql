-- What somebody was told they have to put right about the agent (session/owed-ops.ts), a JSON array with one
-- entry for each account told, until it's over and their line says so. Null while there's none.
ALTER TABLE SessionState ADD COLUMN owed TEXT;

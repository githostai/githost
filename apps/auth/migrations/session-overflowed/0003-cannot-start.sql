-- A session can also be on githost because no agent could start on its computer: Claude Code was missing or
-- too old there, or didn't trust the agents' folder (githost#639). SQLite can't widen a column's CHECK in
-- place, so the column is made again with the wider one, and what it held carried across.
ALTER TABLE Session ADD COLUMN overflowedNew TEXT CHECK (overflowedNew IN ('offline', 'full', 'removed', 'claude-missing', 'not-trusted'));
UPDATE Session SET overflowedNew = overflowed WHERE overflowed IS NOT NULL;
ALTER TABLE Session DROP COLUMN overflowed;
ALTER TABLE Session RENAME COLUMN overflowedNew TO overflowed;

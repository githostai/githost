-- A session can also be on githost because the computer it ran on was removed, with none left and
-- nobody having chosen where it runs (githost#237). SQLite can't widen a column's CHECK in place, so
-- the column is made again with the wider one, and what it held carried across.
ALTER TABLE Session ADD COLUMN overflowedNew TEXT CHECK (overflowedNew IN ('offline', 'full', 'removed'));
UPDATE Session SET overflowedNew = overflowed WHERE overflowed IS NOT NULL;
ALTER TABLE Session DROP COLUMN overflowed;
ALTER TABLE Session RENAME COLUMN overflowedNew TO overflowed;

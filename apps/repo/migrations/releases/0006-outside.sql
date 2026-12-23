-- The releases aspect, version 6: releases copied from GitHub (githost#605).
-- Who published one there, as issues/0037 keeps an issue's author: `github:<their id there>:<their login then>`
-- beside an account id of 0. Null for one made here.
ALTER TABLE releases ADD COLUMN author_outside TEXT;
-- How many files are attached to it there: they aren't copied, and its page links to them. Null for one made here.
ALTER TABLE releases ADD COLUMN outside_files INTEGER;
-- Newest first by when each was made. A copied one is as old as it is on GitHub, whenever it came, so ids don't
-- say which is newer (releases-sql.ts listReleases).
CREATE INDEX releases_made ON releases (created_at, release_id);

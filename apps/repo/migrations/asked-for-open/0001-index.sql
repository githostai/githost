-- The goals people set that aren't done, by who set each: what agents are on now, and what ended without being done. The
-- page with everything somebody asked for begins with them, however long ago they asked (githost#1169). job's id is its
-- order, so an index by who set it alone pages from the newest to the oldest, and two set in one millisecond both have a place.
--
-- A query repeats the condition as written here, or SQLite doesn't use the index.
CREATE INDEX job_open_by ON job (set_by) WHERE set_by < 1073741824 AND state <> 'done';

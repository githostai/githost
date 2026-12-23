-- The refs aspect, version 21: what a push did, in words. `title` is the first line of the message of the commit an
-- update moved its ref to, where whoever wrote the update had it at hand (githost/githost#929), so a list of pushes
-- says more than ids without reading a commit for each. Null for the rest, and for every update from before this.
--
-- Somebody's words, so they go when a commit is removed for good (refs-actor.ts refs/clear-titles).
-- Adds a column, which rewrites no row.
ALTER TABLE ref_log ADD COLUMN title TEXT;

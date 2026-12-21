-- The repositories a status names, by id, where everyone could read them all when it was said: a JSON
-- list of this organization's own public ones, its issue's first. NULL for every other status, one from
-- before this was kept or brought back by a restore included, and once it's removed. Only these can be
-- on the organization's public list (status-shown-ops.ts), and nothing fills one in later: how the
-- repositories stand afterwards doesn't say who could read them then.
ALTER TABLE status ADD COLUMN shown_repos TEXT;

CREATE INDEX status_shown ON status (seq) WHERE shown_repos IS NOT NULL;

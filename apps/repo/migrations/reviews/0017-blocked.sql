-- Whether an open issue is blocked by an open one, and whether it blocks one: search's is:blocked and
-- is:blocking (#189). What it's blocked by isn't here: blocked-by: and blocking: read that from the
-- issue they name. Null for an entry last sent before this: its Repo says it with its next change, or when it's asked to retell.
ALTER TABLE reviews ADD COLUMN blocked INTEGER;
ALTER TABLE reviews ADD COLUMN blocking INTEGER;

-- The few that are, for a search to read alone.
CREATE INDEX reviews_blocked ON reviews (repo_id) WHERE blocked = 1;
CREATE INDEX reviews_blocking ON reviews (repo_id) WHERE blocking = 1;

-- A commit's statuses are listed newest first and counted, never looked up by context here
-- (ci_status_latest has each context's newest). So the index keeps them in the order they're listed, and
-- a page reads only its own rows. Swaps one index for another, no stored data.
DROP INDEX ci_statuses_oid;
CREATE INDEX ci_statuses_oid ON ci_statuses (oid, status_id);

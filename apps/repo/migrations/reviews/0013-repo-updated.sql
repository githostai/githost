-- One repository's issues or pull requests in the update order (a search with repo:, #448): a page
-- walks this index from where the last one stopped, so it reads its own rows however deep it is and
-- however many match. It takes the place of an index on the update time alone, so an update writes as
-- many index rows as before: a list of both kinds merges a walk of each (reviews-sql.ts reviewsPage),
-- and the prune walks reviews_kind_updated.
DROP INDEX reviews_updated;

CREATE INDEX reviews_repo_updated ON reviews (repo_id, kind, updated_at, number);

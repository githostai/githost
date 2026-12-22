-- One actor's events are read repository by repository, in those their reader reads (feed-ops.ts actedBy):
-- by this index, the repositories they acted in are a seek each, and so is the newest event in each.
CREATE INDEX feed_events_actor_repo ON feed_events (actor_id, repo_id, seq);

DROP INDEX feed_events_actor;

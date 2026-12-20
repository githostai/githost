-- Every agent a Tenant holds is listed as its account arrives, so nothing is left to fill in. A message
-- still queued to fill would be held and logged for good (@githost/lib queue.ts, a type the code
-- doesn't know), so it goes.
DROP TABLE agent_listing_fill;
DELETE FROM actor_queue WHERE type = 'listing/fill';

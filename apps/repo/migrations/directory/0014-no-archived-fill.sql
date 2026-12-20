-- Every repository's facts say whether it's archived, so none is left to ask. A message still queued to
-- ask would be held and logged for good (@githost/lib queue.ts, a type the code doesn't know), so it goes.
DROP TABLE archived_backfill;
DELETE FROM actor_queue WHERE type = 'directory/archived';

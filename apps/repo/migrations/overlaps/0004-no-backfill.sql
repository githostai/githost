-- The overlaps aspect, version 4: every repository has queued its backfill, and branches open since get
-- their rows from their own pushes (the sweep) and pull requests from their merge/compute, so the mark
-- and the backfill's message go. A queued overlaps/pulls would be held and logged for good (@githost/lib
-- queue.ts, a type the code doesn't know): its rows go, and so does each step of it a group holds, as
-- the backfill queued it beside its sweep in one transaction. What's left of a group runs as it would,
-- in its order.
DROP TABLE overlaps_backfill;
DELETE FROM actor_queue WHERE type = 'overlaps/pulls';
-- A group of nothing else goes whole first: two left empty would share a key, (type, payload).
DELETE FROM actor_queue
WHERE type = 'queue/group'
  AND NOT EXISTS (
    SELECT 1 FROM json_each(actor_queue.payload, '$.steps')
    WHERE json_extract(value, '$.message.type') != 'overlaps/pulls'
  );
UPDATE actor_queue
SET payload = json_object(
  'steps',
  json((
    SELECT json_group_array(json(value) ORDER BY key)
    FROM json_each(actor_queue.payload, '$.steps')
    WHERE json_extract(value, '$.message.type') != 'overlaps/pulls'
  ))
)
WHERE type = 'queue/group'
  AND EXISTS (
    SELECT 1 FROM json_each(actor_queue.payload, '$.steps')
    WHERE json_extract(value, '$.message.type') = 'overlaps/pulls'
  );

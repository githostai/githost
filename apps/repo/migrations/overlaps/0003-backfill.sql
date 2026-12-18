-- Rows for the branches and pull requests already open, which have none: the queue's own messages,
-- each a page per step. overlaps/sweep measures every branch that no open pull request heads;
-- merge/base has each open pull request's merge/compute write its row, against its own base. The
-- object's next request arms the alarm. An object with no refs (a new repository) queues nothing.
INSERT INTO actor_queue (type, payload, priority, scheduled, attempts, createdAt)
  SELECT 'overlaps/sweep', '{"type":"overlaps/sweep","after":""}', 1, 0, 0, 0
  WHERE EXISTS (SELECT 1 FROM refs);
INSERT INTO actor_queue (type, payload, priority, scheduled, attempts, createdAt)
  SELECT 'merge/base', json_object('type', 'merge/base', 'baseRef', base_ref, 'after', 0), 1, 0, 0, 0
  FROM (SELECT DISTINCT base_ref FROM merge_open);

-- Every Tenant checks its audit log's names once a day, from the day it's made (githost/githost#435,
-- src/tenant/audit-names.ts): each check queues the next, so one that names nobody yet is a read of
-- nothing. A Tenant made before this gets its first check now; on a new one, whose `tenant` row is
-- written after its migrations run, this does nothing, and it's made with its first check a day out.
INSERT INTO actor_queue (type, payload, messageId, priority, scheduled)
  SELECT 'reach/audit-names', '{"type":"reach/audit-names","after":""}', 0, 1, 0
  WHERE EXISTS (SELECT 1 FROM tenant)
    AND NOT EXISTS (SELECT 1 FROM actor_queue WHERE type = 'reach/audit-names');

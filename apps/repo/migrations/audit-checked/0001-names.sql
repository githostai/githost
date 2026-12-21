-- Every audit log that holds an account's name checks its names once a day (githost/githost#435,
-- src/tenant/audit-names.ts), however it heard them. The first name queues the first check, a day on;
-- each check queues the next. A log that holds names already gets its first check now.
CREATE TRIGGER audit_names_checked AFTER INSERT ON audit_names
WHEN new.kind = 'account'
  AND NOT EXISTS (SELECT 1 FROM actor_queue WHERE type = 'reach/audit-names')
BEGIN
  INSERT INTO actor_queue (type, payload, messageId, priority, scheduled)
    VALUES ('reach/audit-names', '{"type":"reach/audit-names","after":""}', 0, 1, new.since + 86400000);
END;
INSERT INTO actor_queue (type, payload, messageId, priority, scheduled)
  SELECT 'reach/audit-names', '{"type":"reach/audit-names","after":""}', 0, 1, 0
  WHERE EXISTS (SELECT 1 FROM audit_names WHERE kind = 'account')
    AND NOT EXISTS (SELECT 1 FROM actor_queue WHERE type = 'reach/audit-names');

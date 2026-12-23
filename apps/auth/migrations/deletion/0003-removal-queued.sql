-- An organization deleted before these were queued with its mark: its computers removed and its plan ended, now;
-- its owners reminded, a week before nobody can restore it; and its removal for good, once nobody can
-- (deletion-ops.ts remove, githost/githost#862).
INSERT INTO actor_queue (type, payload, messageId, priority, scheduled)
  SELECT 'runner/org-gone', json_object('type', 'runner/org-gone'), 0, 0, 0 FROM OrgDeletion WHERE true
  ON CONFLICT DO NOTHING;
INSERT INTO actor_queue (type, payload, messageId, priority, scheduled)
  SELECT 'billing/end', json_object('type', 'billing/end'), 0, 0, 0 FROM OrgDeletion WHERE true
  ON CONFLICT DO NOTHING;
INSERT INTO actor_queue (type, payload, messageId, priority, scheduled)
  SELECT 'deletion/remind', json_object('type', 'deletion/remind', 'at', at), 0, 1, until - 604800000 FROM OrgDeletion WHERE true
  ON CONFLICT DO NOTHING;
INSERT INTO actor_queue (type, payload, messageId, priority, scheduled)
  SELECT 'deletion/end', json_object('type', 'deletion/end', 'at', at), 0, 1, until FROM OrgDeletion WHERE true
  ON CONFLICT DO NOTHING;

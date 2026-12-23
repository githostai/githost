-- A telling now says whether each agent is at work, which agent started it and where it asked (githost#157), so whoever was told
-- before is told again, once. On a new object nobody has been, and this does nothing.
INSERT INTO actor_queue (type, payload, messageId, priority, scheduled)
  SELECT 'needs/tell', '{"type":"needs/tell","person":' || person_id || '}', 0, 1, 0 FROM needs_sent;

-- A line's lane (slots/0017) follows its thread and its ask in the write that changes them, whoever
-- makes it. A read line is moved only while it's unacknowledged: the others are in no lane's index. One
-- that's unread again always leaves lane 2, since it may be about to ring.
UPDATE slots SET lane = 1 WHERE lane = 0 AND key IN (SELECT key FROM asks WHERE outside > 0);
CREATE TRIGGER slots_lane_read AFTER UPDATE OF unread, done ON threads
WHEN old.unread = 1 AND old.done = 0 AND (new.unread = 0 OR new.done = 1) BEGIN
  UPDATE slots SET lane = 2 WHERE key = new.key AND fired IS NOT NULL AND (delivered IS NULL OR delivered != fired);
END;
CREATE TRIGGER slots_lane_unread AFTER UPDATE OF unread, done ON threads
WHEN (old.unread = 0 OR old.done = 1) AND new.unread = 1 AND new.done = 0 BEGIN
  UPDATE slots SET lane = EXISTS (SELECT 1 FROM asks a WHERE a.key = new.key AND a.outside > 0) WHERE key = new.key AND lane = 2;
END;
CREATE TRIGGER slots_lane_held AFTER UPDATE OF outside ON asks
WHEN (old.outside > 0) != (new.outside > 0) BEGIN
  UPDATE slots SET lane = new.outside > 0 WHERE key = new.key AND lane != 2;
END;
CREATE TRIGGER slots_lane_forgotten AFTER DELETE ON asks WHEN old.outside > 0 BEGIN
  UPDATE slots SET lane = 0 WHERE key = old.key AND lane = 1;
END;
-- The same where retention took the thread before the slot, and the next ring makes it anew.
CREATE TRIGGER slots_lane_made AFTER INSERT ON threads WHEN new.unread = 1 AND new.done = 0 BEGIN
  UPDATE slots SET lane = EXISTS (SELECT 1 FROM asks a WHERE a.key = new.key AND a.outside > 0) WHERE key = new.key AND lane = 2;
END;

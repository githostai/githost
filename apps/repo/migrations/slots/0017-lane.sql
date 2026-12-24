-- Which of the unacknowledged lines a delivery may take, so that no take walks past the others
-- (githost/githost#1001): 0, the agent's now; 1, it waits for a turn something else starts (asks' outside);
-- 2, its thread was read or is done, so there's nothing left to hand over. asks/0002's triggers keep it.
ALTER TABLE slots ADD COLUMN lane INTEGER NOT NULL DEFAULT 0;
DROP INDEX slots_unacked;
UPDATE slots SET lane = 2 WHERE fired IS NOT NULL AND (delivered IS NULL OR delivered != fired)
  AND key IN (SELECT key FROM threads WHERE unread = 0 OR done = 1);
CREATE INDEX slots_unacked ON slots (lane, at, key) WHERE fired IS NOT NULL AND (delivered IS NULL OR delivered != fired);
-- Lines kept back for a while (waitSlot): few, and found without walking the rest.
CREATE INDEX slots_wait ON slots (wait_until) WHERE wait_until IS NOT NULL;

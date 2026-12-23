-- Since when a waiting message has been failing, or null (githost/githost#854). What a Domain has stuck is
-- read from it (queue-ops.ts drain), whichever way its receivers try again: by throwing, or by queueing
-- their own next try. The index has entries only for a message that's failing, so one that isn't costs
-- what it did.
ALTER TABLE actor_queue ADD COLUMN failing INTEGER;

CREATE INDEX actor_queue_failing ON actor_queue (failing, scheduled) WHERE failing IS NOT NULL;

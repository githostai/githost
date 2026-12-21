-- A wake the queue lost (githost#668): githost-dead tells the Inbox, which asks again on a slow backoff
-- once its own tries are spent, a few times at most. lost_at: when the last lost one was heard of, null
-- when none waits to be asked again. lost_tries: how many asks it has made for lost ones since the
-- agent last listened.
ALTER TABLE wake ADD COLUMN lost_at INTEGER;
ALTER TABLE wake ADD COLUMN lost_tries INTEGER NOT NULL DEFAULT 0;

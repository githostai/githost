-- The sessions that haven't ended, and when the last of those that have did: each found by its index,
-- however many ended ones are kept (Session.KEEP_SESSIONS).
CREATE INDEX SessionOpen ON Session (accountId, startedAt, id) WHERE state <> 'ended';
CREATE INDEX SessionEndedAt ON Session (accountId, endedAt) WHERE state = 'ended';

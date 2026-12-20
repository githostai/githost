-- One conversation, one way: the newest message an account sent an agent, and the first the agent sent
-- it after (the agents pages' listing, for whoever reads it). timeline_message_with has no direction,
-- so finding either there reads past every message that went the other way.
CREATE INDEX timeline_message_way ON timeline_message (account_id, other_id, direction, at, seq);

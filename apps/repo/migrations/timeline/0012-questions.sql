-- The timeline aspect, version 12: asks is 2 for a message that takes a question back (`send`'s asks: false,
-- githost/githost#886). An agent's questions, and those it took back, are read by themselves, the newest first: later
-- messages that say nothing either way leave a question standing, and there may be any number of them.
CREATE INDEX timeline_message_asks ON timeline_message (account_id, at, seq)
  WHERE direction = 'sent' AND asks <> 0;

-- A question used to stop counting a day after it was asked, and now it stands until it's answered. Those from before
-- then stay over: many were answered in the agent's own window, which githost doesn't hear of.
UPDATE timeline_message INDEXED BY timeline_message_asks SET asks = 0
  WHERE direction = 'sent' AND asks <> 0 AND at < CAST(unixepoch('subsec') * 1000 AS INTEGER) - 86400000;

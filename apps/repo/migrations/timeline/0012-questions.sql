-- The timeline aspect, version 12: asks is 2 for a message that takes a question back (`send`'s asks: false,
-- githost/githost#886). An agent's questions, and those it took back, are read by themselves, the newest first: later
-- messages that say nothing either way leave a question standing, and there may be any number of them.
CREATE INDEX timeline_message_asks ON timeline_message (account_id, at, seq)
  WHERE direction = 'sent' AND asks <> 0;

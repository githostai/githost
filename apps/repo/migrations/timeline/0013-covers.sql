-- The timeline aspect, version 13: which of the agent's questions a message it received answers (githost/githost#955).
-- answers: the one question it was written under. covers: the time up to which it answers what its writer had been asked,
-- as the page it was written on showed them; 0 answers nothing. Both null, as in every message from before this: all
-- that was asked by the time it was sent.
ALTER TABLE timeline_message ADD COLUMN answers TEXT;
ALTER TABLE timeline_message ADD COLUMN covers INTEGER;

-- How far one account's messages to the agent answer what it asked them: one seek.
CREATE INDEX timeline_message_covers ON timeline_message
  (account_id, other_id, coalesce(covers, CASE WHEN answers IS NULL THEN at END))
  WHERE direction = 'received';

-- Whether one question was answered by itself: one seek.
CREATE INDEX timeline_message_answers ON timeline_message (account_id, other_id, answers)
  WHERE direction = 'received' AND answers IS NOT NULL;

-- When a question stopped waiting: answered, or taken back. Written with the message that ended it, so an agent's open
-- questions are read alone, the oldest first, however many it has asked since. One its person closed has asks 0.
-- `+q.at`: a plain column's affinity would keep the comparison from the index, whose last column is an expression.
ALTER TABLE timeline_message ADD COLUMN over_at INTEGER;
UPDATE timeline_message AS q INDEXED BY timeline_message_asks SET over_at = q.at
  WHERE direction = 'sent' AND asks <> 0 AND asks = 1 AND (
    EXISTS (SELECT 1 FROM timeline_message r INDEXED BY timeline_message_covers
      WHERE r.account_id = q.account_id AND r.other_id = q.other_id AND r.direction = 'received'
        AND coalesce(r.covers, CASE WHEN r.answers IS NULL THEN r.at END) >= +q.at)
    OR EXISTS (SELECT 1 FROM timeline_message b INDEXED BY timeline_message_asks
      WHERE b.account_id = q.account_id AND b.direction = 'sent' AND b.asks <> 0 AND b.asks = 2
        AND b.other_id = q.other_id AND b.at >= q.at));

-- An agent's open questions, and those to one account: a row each, read in the order they were asked.
CREATE INDEX timeline_message_open ON timeline_message (account_id, at, seq)
  WHERE direction = 'sent' AND asks = 1 AND over_at IS NULL;
CREATE INDEX timeline_message_open_to ON timeline_message (account_id, other_id, at, seq)
  WHERE direction = 'sent' AND asks = 1 AND over_at IS NULL;

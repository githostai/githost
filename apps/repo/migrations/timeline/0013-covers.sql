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

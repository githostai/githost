-- When the Inbox's owner last wrote to each agent that answers to them, for which of the questions it asked them in
-- messages that answered (githost#953). One row for each agent. An answer written under one message is kept on that
-- message instead (slots.answered_at), since it answers no other.
-- shown_at: when the newest page they wrote on was drawn: what had been sent by then is answered. shown_wrote_at: when
-- they wrote there. at: when they last wrote where nobody knows what they were shown, as from their own Claude Code:
-- what they had read by then is answered.
CREATE TABLE wrote_to (
  agent_id INTEGER PRIMARY KEY,
  shown_at INTEGER,
  shown_wrote_at INTEGER,
  at INTEGER
);

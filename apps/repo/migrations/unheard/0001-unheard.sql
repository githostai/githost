-- The Inbox's blocked aspect (src/inbox/blocked/, githost/githost#1176): a message from somebody its owner's list blocks.
-- It's never shown and its words aren't kept, only what lets its sender ask after it, or send it again, and hear what
-- they'd hear of any message nobody has read.
CREATE TABLE unheard (
  id TEXT PRIMARY KEY,
  sender_id INTEGER NOT NULL,
  -- Who answers for the sender, an agent: account ids, JSON.
  above TEXT NOT NULL,
  at INTEGER NOT NULL,
  -- A digest of its words, to tell the same ones sent again from others.
  digest TEXT NOT NULL
) STRICT, WITHOUT ROWID;
CREATE INDEX unheard_at ON unheard (at);

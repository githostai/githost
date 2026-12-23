-- Where in a session's conversation its agent answered a message a person sent it (githost/githost#874), so
-- the page it was written on can show the answer. Places only, never the words: they're read from the
-- transcript itself, by whoever may read it, and go when it goes. A line keeps its bytes for as long as it's
-- kept, so a place stays true. The rows go with the conversation's parts.
CREATE TABLE TranscriptAnswer (
  accountId INTEGER NOT NULL,
  session TEXT NOT NULL,
  -- The delivery that gave the agent the message, as the conversation names it: the digits of its ring.
  delivery TEXT NOT NULL,
  -- When it was given, by the conversation's clock; null where its line doesn't say.
  givenAt INTEGER,
  -- What the agent said first, before it used a tool: when, and its line. Null: nothing.
  firstAt INTEGER,
  firstStart INTEGER,
  firstLength INTEGER,
  -- What it said last in that turn, so far.
  lastAt INTEGER,
  lastStart INTEGER,
  lastLength INTEGER,
  -- 1 once it used a tool after the message: what it says from then on isn't the first.
  worked INTEGER NOT NULL DEFAULT 0,
  -- 1 while no later turn has begun in the conversation.
  open INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (accountId, session, delivery)
) WITHOUT ROWID;

-- The ones an append may add to: a turn's few.
CREATE INDEX TranscriptAnswerOpen ON TranscriptAnswer (accountId, session) WHERE open = 1;

-- The subagents at work in a session now (githost/githost#884), for its agent's page to name. A row is written as
-- the conversation shows a call that starts one, and deleted as it shows that one ended, so an agent with none at
-- work has none here.
CREATE TABLE TranscriptTask (
  accountId INTEGER NOT NULL,
  session TEXT NOT NULL,
  -- The id of the call that started it.
  callId TEXT NOT NULL,
  -- What it's on, in the agent's words: the call's description, its credentials written over as the conversation's are.
  words TEXT NOT NULL,
  -- When it was started, by the conversation's clock.
  at INTEGER NOT NULL,
  -- What Claude Code calls it once it runs in the background, by which the agent can stop it; else null.
  task TEXT,
  PRIMARY KEY (accountId, session, callId)
) WITHOUT ROWID;

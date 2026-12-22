-- What a session's subagents did (githost/githost#612), each one's conversation an object of its own in R2,
-- beside the session's and never in it: a call there that started one has its id. It goes with the
-- conversation, and a session keeps MAX_SUBAGENTS.
CREATE TABLE TranscriptSubagent (
  accountId INTEGER NOT NULL,
  session TEXT NOT NULL,
  -- The id of the call that started it, whichever agent of the session made it.
  callId TEXT NOT NULL,
  -- Its R2 object, a key of its own each time it's sent.
  objectKey TEXT NOT NULL,
  -- 'finished', or 'cut-off' where its session ended first.
  state TEXT NOT NULL CHECK (state IN ('finished', 'cut-off')),
  bytes INTEGER NOT NULL,
  -- When it was last sent.
  at INTEGER NOT NULL,
  PRIMARY KEY (accountId, session, callId)
) WITHOUT ROWID;

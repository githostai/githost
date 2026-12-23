-- The questions an agent's Claude Code asked a person, such as whether it may run a command, that somebody may
-- answer on githost (githost/githost#841), at the agent's own object. What was asked and what was said with the
-- answer are kept only until the question is over (src/question/question-ops.ts); that it was asked, who
-- answered it and how it ended stay.
CREATE TABLE Question (
  id TEXT PRIMARY KEY,
  -- The session that asked, its window's generation (null: a runner started it), and Claude Code's id for the step.
  session TEXT NOT NULL,
  live INTEGER,
  step TEXT NOT NULL,
  tool TEXT NOT NULL,
  -- The step's input as one string, exactly as a person reads it, and that string's SHA-256.
  input TEXT,
  digest TEXT NOT NULL,
  -- 'masked' or 'long' where a part of the real input isn't in it: then it can't be allowed here. 'off': answering
  -- from githost isn't turned on there, so none of it is.
  hidden TEXT,
  reason TEXT,
  folder TEXT,
  helper TEXT,
  askedAt INTEGER NOT NULL,
  -- 'yes' or 'no', the words with it, who, through what (JSON), and when. Null while nobody has answered, and
  -- again once an answer wasn't taken in time.
  answer TEXT,
  words TEXT,
  answeredBy INTEGER,
  through TEXT,
  answeredAt INTEGER,
  -- When the plugin that asked took the answer, and when the last one that nobody took was given.
  takenAt INTEGER,
  missedAt INTEGER,
  -- How it ended, and when. Null: still open.
  ended TEXT,
  endedAt INTEGER,
  UNIQUE (session, step)
) STRICT;

-- Who has been told that the agent waits for them, or is about to be: one row a person, until they've been told that
-- it's over (src/question/question-notice-ops.ts).
CREATE TABLE QuestionNotice (
  person INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  title TEXT NOT NULL,
  sent INTEGER NOT NULL,
  over INTEGER NOT NULL
) STRICT;

CREATE INDEX QuestionOpen ON Question (askedAt) WHERE endedAt IS NULL;
CREATE INDEX QuestionEnded ON Question (answeredBy IS NOT NULL, endedAt) WHERE endedAt IS NOT NULL;

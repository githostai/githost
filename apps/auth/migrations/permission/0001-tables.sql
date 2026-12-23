-- What an agent on githost's own machine asked its person for and went on without (githost/githost#918), and the yes
-- that waits for the agent to run it once. At the agent's own object. The words are kept until the question or its yes
-- is over (src/question/permission-ops.ts).
CREATE TABLE Permission (
  id TEXT PRIMARY KEY,
  -- The session that asked first, and which of its helpers.
  session TEXT NOT NULL,
  helper TEXT,
  tool TEXT NOT NULL,
  -- The step's input as one string, exactly as a person reads it, and that string's SHA-256.
  input TEXT,
  digest TEXT NOT NULL,
  -- A SHA-256 over what the step does and the folder it does it in, without what only describes it. It stays after a
  -- no, so that the same step asked for again says so. It never leaves this object.
  same TEXT,
  reason TEXT,
  -- What in the repository's settings had it asked.
  rule TEXT,
  folder TEXT,
  askedAt INTEGER NOT NULL,
  -- 'yes' or 'no', who, through what (JSON), and when. `openedWith`: the sign-in or token it was given on, which a yes
  -- ends with.
  answer TEXT,
  answeredBy INTEGER,
  through TEXT,
  openedWith TEXT,
  answeredAt INTEGER,
  -- Claude Code's id for the one step that ran on the yes, and when.
  usedStep TEXT,
  usedAt INTEGER,
  -- How it ended, and when. Null: nobody has answered, or its yes still stands.
  ended TEXT,
  endedAt INTEGER
) STRICT;

CREATE INDEX PermissionOpen ON Permission (askedAt) WHERE endedAt IS NULL;
CREATE INDEX PermissionEnded ON Permission (answeredBy IS NOT NULL, endedAt) WHERE endedAt IS NOT NULL;
CREATE INDEX PermissionSame ON Permission (same, endedAt) WHERE same IS NOT NULL;

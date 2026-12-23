-- At an agent somebody took over: each agent below it that stopped with it, or whose Remote Control went off, until
-- the person they all answered to has been told in one line (src/tree/below-ops.ts, githost#847).
CREATE TABLE StoppedBelow (
  -- Whoever headed their chain before.
  toId INTEGER NOT NULL,
  agentId INTEGER NOT NULL,
  login TEXT NOT NULL,
  -- It had a session, which stopped.
  stopped INTEGER NOT NULL,
  -- Its Remote Control, on that person's Claude sign-in, went off.
  remote INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (toId, agentId)
) STRICT, WITHOUT ROWID;

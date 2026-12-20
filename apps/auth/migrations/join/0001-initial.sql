-- The join aspect of the Account Domain (src/join/), at the account a computer will belong to: each code
-- its page made, and what came of it (the wiki's How-a-persons-computer-runs-agents, "Joining with a
-- code").
--
-- Only hashes are kept, of the code and of the secret the computer that answered made. What the computer
-- says of itself is what it says: nothing here is checked. A row goes once its code has run out.
CREATE TABLE ComputerJoin (
  accountId INTEGER NOT NULL,
  id TEXT NOT NULL,
  -- SHA-256, hex.
  codeHash TEXT NOT NULL UNIQUE,
  madeBy INTEGER NOT NULL,
  madeAt INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL,
  -- The computer that answered first: the rest are null until one does.
  secretHash TEXT,
  name TEXT,
  system TEXT,
  capacity INTEGER,
  ip TEXT,
  place TEXT,
  -- Three words, shown on both sides.
  words TEXT,
  answeredAt INTEGER,
  -- The person at the computer said yes.
  allowedAt INTEGER,
  -- The page said yes: who, and the runner it is to be.
  addedBy INTEGER,
  addedAt INTEGER,
  runnerId TEXT,
  -- Either side said no.
  refusedAt INTEGER,
  PRIMARY KEY (accountId, id)
) STRICT;
CREATE INDEX ComputerJoinExpiry ON ComputerJoin (accountId, expiresAt);

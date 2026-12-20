-- RunnerPlacement: which runner each of the owner's agents has a live session on, at most one per
-- agent. Pick counts a runner's load from it; the session aspect writes it.
CREATE TABLE RunnerPlacement (
  accountId INTEGER NOT NULL,
  agentId INTEGER NOT NULL,
  runnerId TEXT NOT NULL,
  since INTEGER NOT NULL,
  PRIMARY KEY (accountId, agentId)
) STRICT;

CREATE INDEX RunnerPlacementRunner ON RunnerPlacement (accountId, runnerId);

-- The runner aspect of the Account Domain (src/runner/), at an owner's object (a person's or an
-- organization's): the runners it registered, each with its credential's hash. Not in Token: a
-- runner credential authenticates as no account, so the credential aspect's verify never finds
-- it.
--
-- Runner: a removed runner keeps its row with revokedAt set, and its credential stops at once.
-- One of kind `container` is one agent's own, made by githost on its first start. It has no
-- credential, so no hash: the engine Worker signs for it, each call naming its agent.
CREATE TABLE Runner (
  accountId INTEGER NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('local', 'container')),
  capacity INTEGER NOT NULL CHECK (capacity >= 1 AND capacity <= 64),
  -- The credential's SHA-256, hex (credential.ts `hash`): its text is never stored.
  hash TEXT UNIQUE,
  -- The one agent a container is for.
  agentId INTEGER,
  -- The person who registered it, or first started the container's agent.
  createdBy INTEGER NOT NULL,
  createdAt INTEGER NOT NULL,
  lastUsedAt INTEGER,
  revokedAt INTEGER,
  -- Who removed a runner (docs/api/runners.md): 'owner' when its person or an org owner removed it
  -- (DELETE /runners/:id), 'self' when the computer removed itself on its own credential (githostd's
  -- `leave`, POST /runner/leave). NULL while it isn't removed.
  revokedBy TEXT CHECK (revokedBy IN ('owner', 'self')),
  -- Columns of Runner, in an aspect of their own: whether a computer's socket to githost is open, as its RunnerQueue last told it
  -- (runner/link), and when it opened or closed (ms). Null: it has never had one (a githostd that polls, or
  -- a container), and its last call says whether it's online. Written once each time it opens or closes.
  linked INTEGER CHECK (linked IN (0, 1)),
  linkedAt INTEGER,
  CHECK ((kind = 'container') = (agentId IS NOT NULL)),
  CHECK ((kind = 'container') = (hash IS NULL)),
  PRIMARY KEY (accountId, id)
) STRICT;

CREATE INDEX RunnerLive ON Runner (accountId, kind, name, id) WHERE revokedAt IS NULL;

CREATE UNIQUE INDEX RunnerAgent ON Runner (accountId, agentId) WHERE agentId IS NOT NULL;

-- What GET /runners lists of the removed: the owner's, removed in the last 30 days.
CREATE INDEX RunnerRemoved ON Runner (accountId, revokedAt) WHERE revokedAt IS NOT NULL;

-- Who may start agents on a computer (program projects/product/notebooks/runners.md, "Where a new agent
-- runs, and who decides"): whoever registered it always, and the accounts on its list, which only they
-- add to. Kept with the machine, not in a grant, because a start costs the computer's person their
-- machine, and an agent with no grant may do all its owner's roles allow.
--
-- RunnerAllowed: the list as it stands. RunnerAllowedChange: every add and removal, who made it,
-- through what (a personal token's id, or "session"), and when, so the history can move to the record
-- of access (projects/product/issues/who-gave-access.md).
CREATE TABLE RunnerAllowed (
  accountId INTEGER NOT NULL,
  runnerId TEXT NOT NULL,
  allowedId INTEGER NOT NULL,
  addedBy INTEGER NOT NULL,
  addedAt INTEGER NOT NULL,
  PRIMARY KEY (accountId, runnerId, allowedId)
) STRICT;

CREATE TABLE RunnerAllowedChange (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  accountId INTEGER NOT NULL,
  runnerId TEXT NOT NULL,
  allowedId INTEGER NOT NULL,
  change TEXT NOT NULL CHECK (change IN ('added', 'removed')),
  changedBy INTEGER NOT NULL,
  through TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;

CREATE INDEX RunnerAllowedChangeRunner ON RunnerAllowedChange (accountId, runnerId, seq);

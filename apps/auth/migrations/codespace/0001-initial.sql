-- At a person's object: the codespaces they made (src/codespace/). One row for each until it's deleted.
-- Each is also a runner in Runner, of kind 'codespace' with the same id, whose RunnerQueue has its work.
CREATE TABLE Codespace (
  id TEXT PRIMARY KEY NOT NULL,
  -- GitHub's id for it, a number, past every account's id.
  number INTEGER NOT NULL UNIQUE,
  -- Its address, for as long as it lives; and what its person calls it, which they can change.
  name TEXT NOT NULL UNIQUE,
  displayName TEXT NOT NULL,
  -- What it was opened on, whose repository that was when its access was last asked, and always a branch
  -- by name, so a default branch that changes later doesn't change what's cloned; null: no repository.
  repoId INTEGER,
  repoOwnerId INTEGER,
  ref TEXT,
  devcontainerPath TEXT,
  -- The commit whose setup (devcontainer.json) its person said to run when they made it; null: none.
  setupCommit TEXT,
  size TEXT NOT NULL,
  -- Idle this long, it sleeps; asleep this long, it's deleted, 0 being as it falls asleep. One that failed,
  -- or that somebody else stopped, is kept some days whatever this says (codespace-sql.ts).
  idleMinutes INTEGER NOT NULL CHECK (idleMinutes > 0),
  retentionMinutes INTEGER NOT NULL CHECK (retentionMinutes >= 0),
  createdAt INTEGER NOT NULL,
  -- When it last came up; stopping or falling asleep is no use of it.
  lastUsedAt INTEGER NOT NULL,
  -- When it's deleted for age, while it's asleep; null while it's up.
  expiresAt INTEGER,
  -- Its machine's state, as last told, since when, and why when it failed.
  state TEXT NOT NULL CHECK (
    state IN ('Queued', 'Starting', 'Available', 'ShuttingDown', 'Shutdown', 'Failed')
  ),
  stateAt INTEGER NOT NULL,
  stateWhy TEXT,
  -- The organization's owner who stopped it; null when its person did, or it went to sleep.
  stoppedBy INTEGER,
  -- Whether Claude Code says it's signed in there (null: not known), and whether it ever has.
  signedIn INTEGER CHECK (signedIn IN (0, 1)),
  everSignedIn INTEGER NOT NULL DEFAULT 0 CHECK (everSignedIn IN (0, 1)),
  -- What its person last chose: whether their agents may work there. Sleep, a crash and a lost connection
  -- leave it alone. `choice` is that choice's number, which its queue counts, so an older word undoes nothing.
  standingBy INTEGER NOT NULL DEFAULT 0 CHECK (standingBy IN (0, 1)),
  choice INTEGER NOT NULL DEFAULT 0,
  -- How many agents are placed there now.
  agents INTEGER NOT NULL DEFAULT 0 CHECK (agents >= 0),
  -- What git said of its clone when it last looked, at gitAt; null: it hasn't.
  gitRef TEXT,
  gitAhead INTEGER,
  gitBehind INTEGER,
  gitUncommitted INTEGER CHECK (gitUncommitted IN (0, 1)),
  gitAt INTEGER,
  -- Counts its changes, so the owner of its repository never takes an older word for a newer one.
  seq INTEGER NOT NULL DEFAULT 0,
  -- The press that made it, so the same one sent again answers these and makes no more.
  madeKey TEXT,
  CHECK (stateWhy IS NULL OR state = 'Failed'),
  CHECK (signedIn IS NOT 1 OR everSignedIn = 1),
  CHECK ((gitAt IS NULL) = (gitUncommitted IS NULL)),
  CHECK ((repoId IS NULL) = (repoOwnerId IS NULL)),
  CHECK ((repoId IS NULL) = (ref IS NULL)),
  CHECK (repoId IS NOT NULL OR (devcontainerPath IS NULL AND setupCommit IS NULL))
) STRICT;

-- The list, last used first; one repository's; those for agents that wait for a sign-in; those up; and the next to go.
CREATE INDEX CodespaceUsed ON Codespace (lastUsedAt, number);
CREATE INDEX CodespaceRepo ON Codespace (repoId, lastUsedAt, number) WHERE repoId IS NOT NULL;
CREATE INDEX CodespaceWaiting ON Codespace (lastUsedAt, number) WHERE standingBy = 1 AND signedIn = 0;
CREATE INDEX CodespaceUp ON Codespace (state) WHERE state NOT IN ('Shutdown', 'Failed');
CREATE INDEX CodespaceExpires ON Codespace (expiresAt) WHERE expiresAt IS NOT NULL;
CREATE INDEX CodespaceMade ON Codespace (madeKey) WHERE madeKey IS NOT NULL;

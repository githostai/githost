-- The agents aspect of the Account Domain (src/agents/): an agent's grant, at the agent's own
-- object. One row, made with the agent at version 0. The home Tenant holds a copy, delivered on the
-- Account stream (account/grant); this row is the authority.
CREATE TABLE AgentGrant (
  accountId INTEGER PRIMARY KEY NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 0),
  -- The grant as JSON (Agents.Grant), or NULL: unrestricted.
  limits TEXT,
  -- A person's choice of an agent's grant (#105): when a person sets an agent's grant, it holds as a
  -- ceiling every other writer stays within, the agent itself, its makers and its peers with
  -- agents: write included, and so does what the agent makes or widens. JSON {by, at, grant}, or
  -- NULL: no person has chosen one, or the last chose none (unrestricted). Only a person replaces it.
  chosen TEXT
) STRICT;

-- The agents aspect at an owner's object (a person's or an organization's): the owner's agents, by
-- name, and the block of ids they're numbered from. An owned agent has no directory row: its name is
-- unique here among the owner's live agents, and its id comes from a block the owner took from the
-- directory (design/directory.md, id_blocks).
CREATE TABLE OwnedAgent (
  accountId INTEGER PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  nameLc TEXT NOT NULL,
  displayName TEXT NOT NULL,
  -- Who made it: the owner (a person), or another of the owner's agents.
  creatorId INTEGER NOT NULL,
  createdAt INTEGER NOT NULL,
  -- 0 while its construction is under way: the name and id are held, the agent may not exist yet.
  -- A retry with the same name and creator finishes it.
  made INTEGER NOT NULL CHECK (made IN (0, 1)),
  revokedAt INTEGER,
  -- A revoked agent stays its owner's, listed and named, and a restore brings it back; a retired one
  -- is gone and its name free again. So revokedAt marks revoked, and liveness is retiredAt's.
  retiredAt INTEGER,
  -- When the agent last told its owner its mark (the agent's clock): an older mark arriving late, as a
  -- retried one can, changes nothing.
  markedAt INTEGER NOT NULL DEFAULT 0,
  -- A placeholder agent (POST /agents/placeholders): an identity from before githost, held under its
  -- name already retired. A placeholder of the same name is made once and answered again; a real
  -- agent's name (live or retired) is never one.
  placeholder INTEGER NOT NULL DEFAULT 0 CHECK (placeholder IN (0, 1)),
  -- The owner's listing row (MECHANISMS.md §1, "Reading agents as a team"): the one row per
  -- agent the agents pages, GET /user/agents and GET /orgs/:org/agents read. Each field is the
  -- agent's own object's copy, pushed on change (session/listed), never read from the agent's
  -- object at list time.
  --
  -- path: the creator chain inside this owner as fixed-width segments (16 hex digits of each id, the
  -- root first), so a subtree is one range of the path index and the tree is one read in path order,
  -- siblings in the order they were made. At most MAX_CLAIMS_CHAIN + 1 segments. NULL until made.
  path TEXT,
  -- How many live agents it made: kept on make, move and retire, never counted at read.
  created INTEGER NOT NULL DEFAULT 0 CHECK (created >= 0),
  -- The generation of the agent's last push here: an older one arriving late changes nothing.
  listedGeneration INTEGER NOT NULL DEFAULT 0,
  -- Its run as its compact state (Session.Compact).
  runState TEXT NOT NULL DEFAULT 'none'
    CHECK (runState IN ('starting', 'running', 'asleep', 'stopping', 'ended', 'unheard', 'none')),
  runSince INTEGER,
  runSession TEXT,
  goal TEXT,
  -- Its stop, if one stands: when, whose login, as what (Stop.Rank), and why in their words.
  stoppedAt INTEGER,
  stoppedBy TEXT,
  stoppedWhy TEXT,
  -- What it reports doing, and its budget. Updated in place, never indexed.
  activity TEXT CHECK (activity IN ('working', 'idle')),
  activitySince INTEGER,
  budget INTEGER,
  budgetSpent INTEGER,
  -- When its state last changed (run, stop, budget spent or funded, made, moved): what the changed
  -- order sorts by. A spend that changes nothing else leaves it, so spend never touches an index.
  changedAt INTEGER NOT NULL DEFAULT 0,
  -- Whether it waits on its owner: suspended for a cause the owner can undo (stopped, budget spent).
  ready INTEGER NOT NULL DEFAULT 0 CHECK (ready IN (0, 1))
) STRICT;

CREATE UNIQUE INDEX OwnedAgentLiveName ON OwnedAgent (nameLc) WHERE retiredAt IS NULL;

-- An owner's agents by their creator, in name order: GET /agents?creator= pages a creator's own.
CREATE INDEX OwnedAgentByCreator ON OwnedAgent (creatorId, nameLc) WHERE retiredAt IS NULL AND made = 1;

-- A retired agent's name is never taken again: anything that named the old agent by owner/name
-- (mentions, review requests, record files, CODEOWNERS) would resolve to another principal.
-- This finds a retired holder by name.
CREATE INDEX OwnedAgentRetiredName ON OwnedAgent (nameLc) WHERE retiredAt IS NOT NULL;

-- The tree, and a subtree as a range.
CREATE INDEX OwnedAgentPath ON OwnedAgent (path) WHERE retiredAt IS NULL AND made = 1;

-- Newest change first.
CREATE INDEX OwnedAgentChanged ON OwnedAgent (changedAt, accountId) WHERE retiredAt IS NULL AND made = 1;

-- Those waiting on their owner, newest change first: a few, whatever the team's size.
CREATE INDEX OwnedAgentReady ON OwnedAgent (changedAt, accountId)
  WHERE ready = 1 AND retiredAt IS NULL AND made = 1;

-- One row: the ids left in the owner's current block (next..last; none when next > last), and how
-- many live agents it has, kept as a count (MAX_AGENTS), never counted.
CREATE TABLE AgentIds (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  next INTEGER NOT NULL,
  last INTEGER NOT NULL,
  live INTEGER NOT NULL CHECK (live >= 0)
) STRICT;

INSERT INTO AgentIds (id, next, last, live) VALUES (1, 0, -1, 0);

-- The tree at an agent's own object: who made it, and its chain up to the root (creator first, at
-- most lib's MAX_CLAIMS_CHAIN links, the seal's own cap). One row, made with the agent.
CREATE TABLE AgentTree (
  accountId INTEGER PRIMARY KEY NOT NULL,
  creatorId INTEGER NOT NULL,
  -- JSON array of account ids, creator first.
  chain TEXT NOT NULL
) STRICT;

-- At an organization's Account: a member who left, while the tokens they made for its agents are
-- revoked a page at a time (rev-authority A2b). `after` is the last agent reached (by id); the row
-- goes when every agent is. `at` is the newest leaving heard: an older message changes nothing.
CREATE TABLE MemberLeft (
  memberId INTEGER PRIMARY KEY NOT NULL,
  at INTEGER NOT NULL,
  after INTEGER NOT NULL DEFAULT 0
) STRICT;

-- Where asking the owner's agents to tell their home Tenant what its listing keeps of them stands
-- (agents-retell-ops.ts): those with an id above `after` are still to be asked; no row: all have been.
-- The Tenant's listing starts without any agent's run or spend, and an agent at rest sends neither by
-- itself. An owner with agents gets its row here; asking starts at its next wake.
CREATE TABLE AgentsRetell (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  after INTEGER NOT NULL,
  queued INTEGER NOT NULL DEFAULT 0 CHECK (queued IN (0, 1))
) STRICT;

-- Stopping an agent with everyone under it (githost#428): what each agent keeps of it, and the walk at
-- the agent it began at, or at a person's own account for all of theirs.

-- At each agent reached: a stop it's under with the agents around it, one row for each top it came
-- from (`rootId`). It stands beside StopMark, the agent's own stop, and starting the tree again takes
-- only its own row, so one stopped by itself, or under another top too, stays stopped.
CREATE TABLE StopTree (
  accountId INTEGER NOT NULL,
  rootId INTEGER NOT NULL,
  -- The top's login then.
  rootLogin TEXT NOT NULL,
  at INTEGER NOT NULL,
  byId INTEGER NOT NULL,
  byLogin TEXT NOT NULL,
  rank TEXT NOT NULL CHECK (rank IN ('agent', 'person', 'owner')),
  why TEXT NOT NULL,
  -- The session this stop ended at work, which goes on when the tree is started again. NULL: it wasn't
  -- working, or another stop had ended it.
  resume TEXT,
  -- It was working outside githost, which can't be stopped from here.
  outside INTEGER NOT NULL CHECK (outside IN (0, 1)),
  PRIMARY KEY (accountId, rootId)
) STRICT;

-- At the top: the last such stop from here, and which way it's going. Kept once it's started again,
-- so its page can say who couldn't start.
CREATE TABLE StopWalk (
  accountId INTEGER PRIMARY KEY NOT NULL,
  going TEXT NOT NULL CHECK (going IN ('stop', 'start')),
  -- Goes up at each press, so a step that waited on its calls doesn't answer for a newer one.
  rev INTEGER NOT NULL,
  at INTEGER NOT NULL,
  byId INTEGER NOT NULL,
  byLogin TEXT NOT NULL,
  rank TEXT NOT NULL CHECK (rank IN ('agent', 'person', 'owner')),
  why TEXT NOT NULL,
  -- Who pressed last, and as what (stop.ts Standing, JSON): an agent of another owner judges them itself.
  asked TEXT NOT NULL,
  -- When they did: `at` stays the stop's own while its agents are started again.
  askedAt INTEGER NOT NULL,
  -- The act its last press began (@githost/lib/audit Cause, JSON): each agent's entries are part of it.
  cause TEXT NOT NULL
) STRICT;

-- At the top: each agent the walk knows of, as it last said it stands. `seq` is the order they were
-- found in, a maker before those it made.
CREATE TABLE StopWalkMember (
  accountId INTEGER NOT NULL,
  memberId INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  -- Still to be asked, from `dueAt`: which way is StopWalk.going. `after`: the last of the agents it made
  -- that it has named. `attempt`: the tries that failed in a row, and `failed` why the last did.
  waiting INTEGER NOT NULL CHECK (waiting IN (0, 1)),
  dueAt INTEGER NOT NULL,
  after INTEGER NOT NULL DEFAULT 0,
  attempt INTEGER NOT NULL DEFAULT 0,
  failed TEXT,
  -- How it stands, in its own words (stop-walk.ts Stands, JSON), and the part that's counted. NULL until
  -- it has answered.
  stands TEXT,
  state TEXT CHECK (state IN ('stopping', 'stopped', 'started', 'spared')),
  PRIMARY KEY (accountId, memberId)
) STRICT;

CREATE UNIQUE INDEX StopWalkMember_seq ON StopWalkMember (accountId, seq);
CREATE INDEX StopWalkMember_waiting ON StopWalkMember (accountId, dueAt, seq) WHERE waiting = 1;

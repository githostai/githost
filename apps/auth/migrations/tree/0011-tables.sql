-- The tree aspect (src/tree/): the agents this account made, and what a revocation still owes them
-- and its listing. One TreeState row in every Account, made here.

-- The agents this account made, or that moved up to it: a revoke reaches them from here.
CREATE TABLE TreeChild (
  childId INTEGER PRIMARY KEY NOT NULL,
  addedAt INTEGER NOT NULL
) STRICT;

CREATE TABLE TreeState (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  -- The listing (an agent's owner, or the directory for a person) is still to be told whether this
  -- account is revoked, as of markAt (this object's clock): a late older mark changes nothing there.
  listedDirty INTEGER NOT NULL CHECK (listedDirty IN (0, 1)),
  markAt INTEGER NOT NULL,
  -- A revocation's cascade through TreeChild while it runs (cascadeAt set): children with ids past
  -- `after` are still to be revoked; `gen` goes up when a child joins meanwhile, so a page that
  -- finds it changed keeps the rewound cursor; `reached` counts the children revoked so far.
  cascadeAt INTEGER,
  after INTEGER NOT NULL,
  gen INTEGER NOT NULL,
  reached INTEGER NOT NULL,
  -- A tree/step message is queued (one at a time), and the failures in a row before it.
  queued INTEGER NOT NULL CHECK (queued IN (0, 1)),
  attempt INTEGER NOT NULL,
  -- A retirement's hand-back (POST /retire): the children move up to this agent's creator, then the
  -- repositories it owns go to its owner. retirePhase is NULL when none runs, else 'children' (TreeChild
  -- past retireAfter is still to move) or 'repos' (its owner's Tenant, from reposCursor; NULL: the
  -- first page). moved and handed count what's done.
  retirePhase TEXT CHECK (retirePhase IN ('children', 'repos')),
  retireAfter INTEGER NOT NULL DEFAULT 0,
  reposCursor TEXT,
  moved INTEGER NOT NULL DEFAULT 0,
  handed INTEGER NOT NULL DEFAULT 0,
  -- Who revoked this account, by rank: 1 when a site administrator did (or a cascade from an account a
  -- site administrator revoked), so only a site administrator restores it.
  revokedByAdmin INTEGER NOT NULL DEFAULT 0,
  -- This agent's chain changed (adopted, or moved up when its creator retired): its children are told
  -- their new chain a page at a time, from past rechainAfter (NULL when none runs), and each tells its
  -- own. rechainGen goes up with each change, so a page told an older chain doesn't move the cursor.
  rechainAfter INTEGER,
  rechainGen INTEGER NOT NULL DEFAULT 0,
  -- This agent's grant was narrowed: its children are told it a page at a time, from past narrowAfter
  -- (NULL when none runs), each keeping only what lies within it and telling its own. narrowGen goes up
  -- with each change, and when a child arrives that was checked against an older grant, so a page told
  -- before that doesn't move the cursor.
  narrowAfter INTEGER,
  narrowGen INTEGER NOT NULL DEFAULT 0,
  -- The newest version of its creator's grant this agent was told of or checked its own against, and
  -- which creator's it was: a change checked against an older one is refused, and an older one told late
  -- is ignored.
  heardFrom INTEGER,
  heardVersion INTEGER,
  -- A retirement's work hand-back, after its repositories: the issues and pull requests it's involved
  -- in (its Inbox's open work, past workAfter) go to its creator, one Repo visit per repository.
  -- workPending is 1 while it runs (retirePhase's CHECK can't take a third phase); workHanded counts
  -- what moved.
  workPending INTEGER NOT NULL DEFAULT 0,
  workAfter TEXT,
  workHanded INTEGER NOT NULL DEFAULT 0,
  -- Who retired this agent, by login as it was then: its page says so after it's gone, the way a stop
  -- names who stopped it. NULL while it isn't retired, or when auth retired it for nobody.
  retiredBy TEXT,
  -- A retirement's child page goes up with each child that joins while the page awaits its moves
  -- (retireGen), so the page's own write keeps the rewound cursor rather than skipping past the
  -- child, the way a revocation's cascade does with `gen`.
  retireGen INTEGER NOT NULL DEFAULT 0
) STRICT;

INSERT INTO TreeState (id, listedDirty, markAt, cascadeAt, after, gen, reached, queued, attempt)
VALUES (1, 0, 0, NULL, 0, 0, 0, 0, 0);

-- A child moving to another creator, other than by this agent's retirement: handed to another of this
-- account's agents (reassign), or passed up to this agent's creator when it was stopped. The row is
-- written by the request and carried out by the saga, which tries a step again until it's done; it
-- goes when the child has arrived (tree-ops movePage). One per child at most.
CREATE TABLE TreeMove (
  childId INTEGER PRIMARY KEY NOT NULL,
  -- The child's new creator, and the chain it heads (JSON ids, toId first).
  toId INTEGER NOT NULL,
  chain TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('reassigned', 'passed')),
  -- Who moved it: who reassigned it, or who stopped this agent.
  byId INTEGER,
  at INTEGER NOT NULL,
  -- A reassign's: the grant toId held when it was asked (JSON; NULL: none, which bounds nothing), which
  -- the child is narrowed to while this account is still its creator, before it's rechained; narrowed
  -- once that's done, so a step tried again after the rechain doesn't ask again.
  "grant" TEXT,
  narrowed INTEGER NOT NULL DEFAULT 0 CHECK (narrowed IN (0, 1)),
  -- The act that moved it (@githost/lib/audit Cause, JSON): the reassign's, or the stop's. The child's
  -- audit entries for the move are part of it. NULL: not known.
  cause TEXT
) STRICT;

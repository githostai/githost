-- The ledger aspect of the Account Domain (src/budget/), at an agent's own object.
--
-- A budget belongs to one agent and covers the agents under it, unless one is given its own share.
-- Everything that happens to it is an entry here: money in, money handed on, and what each agent
-- spent. What's left is the sum, and nothing else is kept of it: its totals, its pace, what went to
-- an issue or a day are all read from these rows (src/budget/ledger.ts).
CREATE TABLE Ledger (
  accountId INTEGER NOT NULL,
  -- Names the act: a call to Claude, a turn and its model, a funding. Seen twice, it counts once.
  id TEXT NOT NULL,
  -- open: a limit begins, here or for the agent given a share. transfer: money in or out. close: a
  -- share ends, and what's left of it moves. spend: what an agent used.
  kind TEXT NOT NULL CHECK (kind IN ('open', 'transfer', 'close', 'spend')),
  at INTEGER NOT NULL,
  -- Money in is positive; money handed on or spent is negative.
  microUsd INTEGER NOT NULL,
  -- A spend: who spent it. The rest: whose share it's of, this account's own or the agent's given it.
  agentId INTEGER NOT NULL,
  -- The budget the money came from or went to (NULL: people's), and who moved it.
  otherId INTEGER,
  byId INTEGER,
  -- A spend: the session, what that was set on (Session.goalKey) and the rule that started it.
  session TEXT,
  goal TEXT,
  rule TEXT,
  model TEXT,
  -- A spend's tokens: read afresh (cache writes included), read from the cache, and written.
  uncached INTEGER NOT NULL DEFAULT 0,
  cached INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  -- What calls to Claude cost is added to one entry for each day, agent, session, goal, rule and model as it
  -- comes, in place of an entry a call (src/budget/budget-spend-ops.ts).
  -- A spend's entry: when the last call added to it was. NULL: the entry is one call, or money.
  lastAt INTEGER,
  PRIMARY KEY (accountId, id)
) STRICT, WITHOUT ROWID;

-- The ledger in the order its books are added up (ledger-sql.ts selectBooks, booksAt): read through
-- this index, not sorted after the read.
CREATE INDEX Ledger_order ON Ledger (accountId, at, id);

-- Whose budget this agent spends from: the newest row. Its own id is a budget of its own. The older
-- rows say whose ledgers hold what it spent before. An agent with no row isn't set up, and spends
-- nothing.
CREATE TABLE SpendsFrom (
  accountId INTEGER NOT NULL,
  since INTEGER NOT NULL,
  budgetId INTEGER NOT NULL,
  PRIMARY KEY (accountId, since)
) STRICT, WITHOUT ROWID;

-- What the agent's home was last told of its spend, for its owner's listing (budget-told-ops.ts).
CREATE TABLE SpendTold (
  accountId INTEGER PRIMARY KEY,
  -- The last telling, and what it said (JSON); null: none yet.
  toldAt INTEGER,
  said TEXT,
  -- When the queued telling is due; null: none is queued.
  dueAt INTEGER,
  -- What the agent itself has spent, in micro-dollars, wherever it was charged: a running total its
  -- home Tenant tells its own spending from (Home's spend, the wiki's What-the-main-pages-read). Counted from now on.
  own INTEGER NOT NULL DEFAULT 0,
  -- When that total began: its first spend. A home that first hears it long after starts counting there.
  ownSince INTEGER,
  -- The running totals this agent sends the budgets above it that it spends from (JSON, Ledger.Run).
  runs TEXT,
  -- The ids of the last turns and calls counted (JSON), so one told again counts once.
  counted TEXT,
  -- What the entries no longer say of its own budget once they're added together (JSON, Ledger.Standing):
  -- its pace, since when it's spent, and when it was last funded.
  books TEXT,
  -- Counts the changes to the ledger, so sums held in memory are known to be the table's.
  rev INTEGER NOT NULL DEFAULT 0
) STRICT;

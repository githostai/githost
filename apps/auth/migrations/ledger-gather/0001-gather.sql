-- Taking back what a whole team hasn't spent, so everybody under an agent spends from its one budget
-- (githost#1139): the walk, at the agent whose budget it is. Both tables are empty but while one goes on, or, in
-- BudgetGather, while the number it set was set without some.

CREATE TABLE BudgetGather (
  accountId INTEGER PRIMARY KEY NOT NULL,
  -- Goes up at each press, so a step that waited on its calls doesn't answer for a newer one.
  rev INTEGER NOT NULL,
  -- `take`: each agent's own budget is taken away, and what's left of it comes back here. `tell`: the
  -- number is set, and each agent hears it, once. `short`: it's over, and the number was set without some;
  -- kept to say so, until the budget is set again.
  phase TEXT NOT NULL CHECK (phase IN ('take', 'tell', 'short')),
  -- What they may spend from here once it's all back, in micro-dollars.
  more INTEGER NOT NULL,
  -- The person who pressed, when, and the act it began (@githost/lib/audit Cause, JSON).
  byId INTEGER NOT NULL,
  byLogin TEXT NOT NULL,
  admin INTEGER NOT NULL CHECK (admin IN (0, 1)),
  at INTEGER NOT NULL,
  cause TEXT,
  -- What the agents are told is left, and when it was set. NULL until then, and where there's no number to say.
  toldLeft INTEGER,
  toldAt INTEGER,
  -- Whoever pressed has been told that it's taking long.
  late INTEGER NOT NULL DEFAULT 0 CHECK (late IN (0, 1)),
  -- What the number was set without, in micro-dollars, how many agents have it, and one of them by name.
  short INTEGER,
  shortAgents INTEGER,
  shortLogin TEXT
) STRICT;

-- Each agent the walk knows of. `seq` is the order they were found in, a maker before those it made. Its row goes
-- once it has been told.
CREATE TABLE BudgetGatherMember (
  accountId INTEGER NOT NULL,
  memberId INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  -- `ask`: still to be asked, from `dueAt`. `took`: it has none of its own, and nothing of its is on the way.
  -- `kept`: it keeps its own, which whoever pressed may not take, or gave it since.
  state TEXT NOT NULL CHECK (state IN ('ask', 'took', 'kept')),
  dueAt INTEGER NOT NULL,
  -- The last of the agents it made that it has named.
  after INTEGER NOT NULL DEFAULT 0,
  -- The tries that failed in a row, and why the last did.
  attempt INTEGER NOT NULL DEFAULT 0,
  failed TEXT,
  -- How often it was asked again because a budget, here or under here, still counts some as handed to it.
  again INTEGER NOT NULL DEFAULT 0,
  -- How much that is, in micro-dollars, once it has been asked often enough: the number is set without it.
  missing INTEGER,
  -- An agent that still had some on its way to this one: once it hasn't, this one is asked again.
  owedBy INTEGER,
  -- NULL until it has answered.
  login TEXT,
  PRIMARY KEY (accountId, memberId)
) STRICT;

CREATE UNIQUE INDEX BudgetGatherMember_seq ON BudgetGatherMember (accountId, seq);
CREATE INDEX BudgetGatherMember_owed ON BudgetGatherMember (accountId, owedBy) WHERE owedBy IS NOT NULL;
CREATE INDEX BudgetGatherMember_due ON BudgetGatherMember (accountId, state, dueAt, seq);

-- What each agent spent here, by what it was for and the budget it was spent from, as auth tells it
-- from that budget's ledger: a sum so far, the larger kept, so a retry or a late message never counts
-- twice or goes back.
--
-- Read only by "where the work stands", the issue sidebar and the Agents tab, through the budget-read
-- filter at auth; never exported, and in no record, webhook or search (export-tables.ts NOT_EXPORTED).
--
-- `subject`: "#12" for a numbered issue or an issue file that holds a number, ":path" for an issue file
-- without one, and "kind/rule" for a rule here that started the agent: its kind ("mod" for a
-- register.ts hook) and its name.
CREATE TABLE costs (
  subject TEXT NOT NULL,
  agent_id INTEGER NOT NULL,
  -- The agent whose budget paid. One agent's sums from two budgets are two rows, which add up.
  budget_id INTEGER NOT NULL,
  -- Whose Account says who may see it.
  owner_id INTEGER NOT NULL,
  micro_usd INTEGER NOT NULL CHECK (micro_usd >= 0),
  -- When it last spent.
  at INTEGER NOT NULL,
  -- The budget's funding this repository has heard is used up (budget.spent); NULL: none.
  spent_funding INTEGER,
  PRIMARY KEY (subject, agent_id, budget_id)
) WITHOUT ROWID;

CREATE INDEX costs_micro_usd ON costs (micro_usd);

-- What the agents a rule here started spent each day (UTC), so "Starts agents here" can say what each
-- hook's agents spent this week. A row for each `costs` row of a rule and day it grew: how much the sum
-- grew by that day, so a retry or a late message, which grows nothing, adds nothing. Days older than a
-- week go as that rule's next is written.
CREATE TABLE cost_days (
  subject TEXT NOT NULL,
  agent_id INTEGER NOT NULL,
  budget_id INTEGER NOT NULL,
  -- Days since 1970 by this repository's clock, when it was told.
  day INTEGER NOT NULL,
  micro_usd INTEGER NOT NULL CHECK (micro_usd >= 0),
  PRIMARY KEY (subject, agent_id, budget_id, day)
) WITHOUT ROWID;

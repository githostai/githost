-- Every day of a burn-up, exactly (githost/githost#483). The walk back through item_states reads at
-- most MAX_STATE_ROWS changes, so a busy Project's older days were cut short. These keep what any day
-- needs in a bounded read: a running total of every change, and what the items no longer counted
-- (archived or deleted) contributed to it. projects-sql.ts logChange and countedAt keep and read them.
--
-- Each change's place in the log: null for the changes from before it, which the walk still reads.
ALTER TABLE item_states ADD COLUMN logged_at INTEGER;

-- Every item's changes, counted as they happen: at each time with one, how much each state has gained
-- and lost since the log began (a change from open to completed: open -1, completed +1; an add: +1).
-- Times only grow, a change logged no earlier than the last, so a time's row is the last at or before it.
CREATE TABLE state_log (
  at INTEGER PRIMARY KEY,
  open INTEGER NOT NULL,
  completed INTEGER NOT NULL,
  not_planned INTEGER NOT NULL,
  closed INTEGER NOT NULL
);

-- The logged changes of the items not counted now, archived or deleted, as a Fenwick tree over their
-- logged_at: the sum of those through a time is the nodes its prefix names, about 21 of at most 42,
-- and taking an item out or putting it back writes about as many for each of its changes.
CREATE TABLE removed_tree (
  node INTEGER PRIMARY KEY,
  open INTEGER NOT NULL,
  completed INTEGER NOT NULL,
  not_planned INTEGER NOT NULL,
  closed INTEGER NOT NULL
);

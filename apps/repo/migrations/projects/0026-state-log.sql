-- Every day of a burn-up, exactly (githost/githost#483). The walk back through item_states reads at
-- most MAX_STATE_ROWS changes, so a busy Project's older days were cut short. These keep what any day
-- needs in a bounded read: a running total of every change, and what the items no longer counted
-- (archived or deleted) contributed to it. projects-sql.ts logChange and changesAfter keep and read them.
--
-- Whether a change is in the log (1), which then holds it at the row's own `at`; 0 for the changes
-- from before it, which the walk still reads.
ALTER TABLE item_states ADD COLUMN logged INTEGER NOT NULL DEFAULT 0 CHECK (logged IN (0, 1));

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

-- The logged changes of the items not counted now, archived or deleted, summed by time at eleven
-- levels: level L's bucket holds those whose time divided by 16^L rounds down to it. A change writes
-- a row a level; the sum through a time is at most 16 rows of level 0 and 15 of each level above.
CREATE TABLE removed_tree (
  level INTEGER NOT NULL,
  bucket INTEGER NOT NULL,
  open INTEGER NOT NULL,
  completed INTEGER NOT NULL,
  not_planned INTEGER NOT NULL,
  closed INTEGER NOT NULL,
  PRIMARY KEY (level, bucket)
) WITHOUT ROWID;

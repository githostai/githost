-- Each item's history as GitHub's burn-up counts it (Projects.ItemState): a row when it's added (`was`
-- null) and whenever its state changes, with the state it left, so the chart reads only the changes
-- in its range (projects-sql.ts selectStates) and walks back from what each item is now. Written by
-- projects-sql.ts insertItem, convertItem and setFacts; deleteItem drops an item's rows.
CREATE TABLE item_states (
  item_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'completed', 'not_planned', 'closed')),
  was TEXT CHECK (was IN ('open', 'completed', 'not_planned', 'closed')),
  PRIMARY KEY (item_id, at)
) WITHOUT ROWID;
-- The changes since a time, newest first: the burn-up's one read. It holds what the read answers (and
-- the key's item_id), so each change read is one index entry and no lookup.
CREATE INDEX item_states_at ON item_states (at DESC, state, was);

-- When the history began, for a Project that had items before it: before then, only when each item was
-- added and when it last closed are known. And how far the seeding of that past from its items has got:
-- the items up to states_after are in, and null is all of them (projects-sql.ts fillItemStates, a page
-- an alarm, so waking a large Project writes nothing that grows with it).
ALTER TABLE project ADD COLUMN states_from INTEGER;
ALTER TABLE project ADD COLUMN states_after INTEGER;
UPDATE project SET states_from = CAST(strftime('%s', 'now') AS INTEGER) * 1000, states_after = 0
  WHERE EXISTS (SELECT 1 FROM items);

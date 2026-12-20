-- How far each base branch's walk has come (docs/contributing/pull-requests.md#when-a-base-moves): which open pull
-- requests can still merge is worked out again only where the base's move can have changed it.
--
-- covered: the tip the last walk reached; null when none has, so the next checks everyone. began: when
-- that walk began. A stored check stands at `covered` when it was made there, or before `began`: the
-- walk looked at it and left it alone (one it didn't leave alone, it deleted). tip, tip_began, after:
-- the walk under way: where it's going, when it began, and the last pull request it looked at; null and
-- 0 between walks. One row per base with open pull requests, gone when it moves with none.
CREATE TABLE merge_walks (
  base_ref TEXT PRIMARY KEY,
  covered TEXT,
  began INTEGER NOT NULL DEFAULT 0,
  tip TEXT,
  tip_began INTEGER,
  after INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- The signed list of githost-runner versions a computer may take by itself, as last read (src/release/runner-list.ts):
-- one row. Apart from settings, whose rows every page's sign-in info reads.
CREATE TABLE runner_list (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  -- The newest list taken, and the SHA-256 of what was signed. 0 and '' before the first.
  number INTEGER NOT NULL,
  digest TEXT NOT NULL,
  -- JSON: its newest entries, when each was first seen, when a list was last read, and what's wrong if one wasn't.
  kept TEXT NOT NULL
) STRICT;

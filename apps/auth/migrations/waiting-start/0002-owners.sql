-- At an organization that owns agents (githost#870): the one line its owners have about those that can't start until they
-- have a way to use Claude, as it was last said. No row until an agent first waits.
CREATE TABLE WaitingStartLine (
  one INTEGER PRIMARY KEY NOT NULL CHECK (one = 1),
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  -- When it was said, and later than anything said before: a delivery of older words is dropped.
  at INTEGER NOT NULL,
  -- Nothing waits any more, and the line says so.
  over INTEGER NOT NULL,
  -- When every owner had heard that an agent waits; NULL until then. Words that change after that ring nobody.
  heardAt INTEGER
) STRICT;

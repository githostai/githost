-- The templates aspect: a repository started from a template, until its files are here.

-- One row, from the create until the files land, a push comes first, or someone starts empty.
-- `heads`: the template's branches to copy, as [{name, oid}], each at the tip it had when asked for.
-- `reader`: whom the template is read for; `maker`: whose commits they are here (both in acts).
-- `due`: when the queued copy runs, which names its message; null once it has failed, and `why` says so.
CREATE TABLE template_start (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  source INTEGER NOT NULL,
  source_name TEXT NOT NULL,
  every_branch INTEGER NOT NULL CHECK (every_branch IN (0, 1)),
  heads TEXT NOT NULL,
  reader INTEGER NOT NULL,
  maker INTEGER NOT NULL,
  due INTEGER,
  why TEXT,
  CHECK ((due IS NULL) = (why IS NOT NULL))
) STRICT;

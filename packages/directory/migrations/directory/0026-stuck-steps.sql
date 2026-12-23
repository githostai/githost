-- Steps that must not be lost and have been failing for half an hour or more, in whichever object each
-- waits (githost/githost#854): what whoever runs the instance is told is stuck. An object replaces its
-- own rows each time it says what it has (stuck.ts tellStuck), and a row counts until `until_at`, so one
-- whose object is gone stops by itself. It names an object by kind and number, and nobody by name.
CREATE TABLE stuck_steps (
  -- The Durable Object's own id: which rows are its.
  object TEXT NOT NULL,
  -- The queue message's type, `<aspect>/<action>`.
  step TEXT NOT NULL,
  -- What it may mean to people (lib queue.ts IfStuck).
  means TEXT NOT NULL,
  -- The object as it's shown: what kind it is, and the number of the account or repository it's of.
  kind TEXT NOT NULL,
  number INTEGER NOT NULL,
  -- When it first failed, and until when this counts (ms).
  since INTEGER NOT NULL,
  until_at INTEGER NOT NULL,
  PRIMARY KEY (object, step)
) STRICT, WITHOUT ROWID;

CREATE INDEX stuck_steps_until ON stuck_steps (until_at);

-- What the account is looking at is a page about a subject, which may have no thread yet: kept by the
-- subject's key, not a thread's id. Nothing is carried over: nothing ever wrote the old table, and a row
-- lasts minutes.
DROP TABLE viewing;

CREATE TABLE viewing (
  key TEXT PRIMARY KEY,
  until INTEGER NOT NULL
) WITHOUT ROWID;

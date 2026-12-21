-- What's ready for the Inbox's owner on each slot (slots/asks.ts), as GET /ready reads it: `ask` is the
-- kind while it stands and null once it's answered, read or put away, so the partial index holds only
-- live ones (a held line, which its person can't read yet, is left out as it's read: naming `held` here
-- would make every write that sets it write this index too). ask_at orders them, the longest waiting
-- first: when the kind last changed. A write names these columns only when the kind changes, so a
-- comment on a pull request that waits on its reviewer writes nothing more. ask_done is the newest version Done put away; only
-- something asked since is ready again. Rows from before this are filled once from outside
-- (projects/platform/statements/slots-0010-fill.sql in the program repository).
ALTER TABLE slots ADD COLUMN ask TEXT;
ALTER TABLE slots ADD COLUMN ask_at INTEGER;
ALTER TABLE slots ADD COLUMN ask_done INTEGER NOT NULL DEFAULT 0;

CREATE INDEX slots_ask ON slots (ask, repo_id, ask_at) WHERE ask IS NOT NULL;

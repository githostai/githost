-- Files kept in Git LFS (githost/githost#601). Git holds a pointer to each, naming its contents'
-- SHA-256 and size; the contents live in R2, never in this object.
CREATE TABLE lfs_objects (
  -- The contents' SHA-256, lowercase hex, as the pointer names it.
  oid TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  -- `expected` from the signing of its upload until R2 is seen to hold it; only `here` is served.
  state TEXT NOT NULL CHECK (state IN ('expected', 'here')),
  -- Where the contents are: lfs/r<repository id>/<random id>/<n>, never used twice. A fork's row may
  -- name a key under another repository's id: borrowed in the network's ledger, and counted in the
  -- storage of the repository the key names, never here.
  key TEXT NOT NULL,
  uploader_id INTEGER NOT NULL,
  uploader_owner_id INTEGER,
  -- When its upload was last signed; once here, when it was found here.
  at INTEGER NOT NULL
) WITHOUT ROWID;

-- What's expected, the longest waiting first, for the clean-up; and what's here, in the order it came,
-- for a fork that asks for the files that came since it last did.
CREATE INDEX lfs_objects_by_state ON lfs_objects (state, at, oid);

-- Files that a push's pointers name and that aren't here: what whoever brought the repository has yet
-- to bring. A file leaves it as it arrives.
CREATE TABLE lfs_missing (
  oid TEXT PRIMARY KEY,
  -- As the pointer says.
  bytes INTEGER NOT NULL
) WITHOUT ROWID;

-- Keys no row names any longer, to be deleted from R2 once `after` has passed: by then no address
-- signed for one still works.
CREATE TABLE lfs_gone (
  after INTEGER NOT NULL,
  key TEXT NOT NULL,
  PRIMARY KEY (after, key)
) WITHOUT ROWID;

-- How far a purge has emptied the repository's folder in R2: the last key it looked at. No row: it
-- hasn't begun.
CREATE TABLE lfs_purge (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  key TEXT NOT NULL,
  done INTEGER NOT NULL CHECK (done IN (0, 1))
);

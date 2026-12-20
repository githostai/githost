-- The packs aspect, version 24: an open push is one row, where the table, its key and the index on
-- `exp` made it three. Every push opens one and deletes it. A receive's id now begins with its expiry
-- (packs-sql.ts receiveId), so the key is in the order the sweep reads, and no index is kept for it.
-- The pushes open as this runs keep the ids their clients hold: plain UUIDs, which sort before every
-- new id, so the sweep still comes to them. Their rows are copied aside rather than the table renamed:
-- SQLite refuses a rename while any trigger names a table that isn't there, as one may in a restore.
CREATE TABLE receives_aside AS SELECT * FROM receives;
DROP TABLE receives;
CREATE TABLE receives (
  id TEXT PRIMARY KEY,
  pack_key TEXT NOT NULL,
  reservation TEXT NOT NULL,
  exp INTEGER NOT NULL,
  -- The claim that started it (a SHA-256 of the token) and when, so its commit can present that same
  -- claim after the claim's own 60 s life: a push may take longer than that.
  seal_hash TEXT,
  started_at INTEGER,
  -- What a push reserved at the Tenant before its size was known (git-receive.ts pushReservation): a
  -- pack stored bigger than it reserves the rest at commit, or is refused. Null: sized otherwise.
  reserved INTEGER,
  -- The packs listed when it opened (comma-separated keys): its pack is counted as having duplicates
  -- when a pack listed since may share objects with it (insertPack's `known`). Null: it doesn't say,
  -- and the packs its check used stand for them.
  listed TEXT,
  -- The multipart upload its start made, for a pack that goes to R2 before the engine sees it: the
  -- receive owns it, and its expiry aborts it. Null: none.
  upload_id TEXT,
  -- A file uploaded from a repository's page before its commit: the account that staged it, the only
  -- one whose commit may name it, and its blob's id, set once its pack is stored.
  staged_by INTEGER,
  blob TEXT
) WITHOUT ROWID;
INSERT INTO receives (id, pack_key, reservation, exp, seal_hash, started_at, reserved, listed, upload_id, staged_by, blob)
  SELECT id, pack_key, reservation, exp, seal_hash, started_at, reserved, listed, upload_id, staged_by, blob FROM receives_aside;
DROP TABLE receives_aside;

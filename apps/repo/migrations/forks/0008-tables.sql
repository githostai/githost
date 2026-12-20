-- The forks aspect (forks.md): this repository's network, and its direct forks.

-- The network this repository is in: one row once it has a parent or a fork. Its id is the
-- network's root repository's id, which names the ledger (NetworkDomain `n<id>`).
CREATE TABLE fork_network (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  network_id INTEGER NOT NULL
);

-- This repository's direct forks, newest first by (created_at, repo_id): the list's keyset.
-- `visibility` as at creation: the list shows public forks and the caller's own.
CREATE TABLE forks (
  repo_id INTEGER PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  visibility TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  -- Who made each fork (forks.md): the account that asked, an agent or a person. A private fork is listed to its
  -- owner and to its maker, so an agent sees the fork it made, which its person owns, and no other of its person's.
  made_by INTEGER,
  -- How many of this repository's direct forks are public and not deleted: GitHub's forks_count, kept in
  -- the same transaction as the row it counts, so reading it is one row. A fork deleted (forks/head-gone,
  -- told to its parent too) is marked gone and leaves the count; restored, it comes back.
  gone INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX forks_created ON forks (created_at DESC, repo_id DESC);

-- The bases that have pulls from this repository's branches (forks.md, "Synchronize"): one row per
-- (branch, base), written by the base's loan when it opens a pull from the branch, dropped when a
-- synchronize finds no open pull there any longer. A push to the branch tells each.
CREATE TABLE fork_outgoing (
  head_ref TEXT NOT NULL,
  base_repo_id INTEGER NOT NULL,
  PRIMARY KEY (head_ref, base_repo_id)
) WITHOUT ROWID;

-- The packs this repository borrows in the network's ledger for a deleted private head, and never
-- lists (forks-adopt.ts): one row per (key, head). The ledger has one borrow per repository
-- whatever it's for, so it goes back only when no listed pack and no other head needs the key. A
-- head whose pull couldn't be adopted keeps its rows until this repository's own purge.
-- A merge-upstream holds the packs it borrows the same way, under this repository's own id, from
-- before its borrow until it lists them.
CREATE TABLE fork_held (
  key TEXT NOT NULL,
  head_repo_id INTEGER NOT NULL,
  PRIMARY KEY (key, head_repo_id)
) WITHOUT ROWID;

-- What each head repository last told this one of itself (forks/head-gone): the event of its own log by
-- which it was deleted or restored. A telling older than that is late, and changes nothing here.
CREATE TABLE fork_heads_told (
  head_repo_id INTEGER PRIMARY KEY,
  seq INTEGER NOT NULL
);

CREATE TABLE fork_count (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  public INTEGER NOT NULL
);

INSERT INTO fork_count (one, public) VALUES (1, 0);

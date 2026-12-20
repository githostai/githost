-- The code index of the default branch (one row).
--
-- `indexed`: the commit the segments index, null before the first build. `segments`: a JSON array
-- of {key, docs, bytes}, at most 8 (search.rs MAX_SEGMENTS, merged geometrically), each an R2
-- object `search/<repo>/<name>.seg`. Superseded segments go to pack_garbage, which packs/collect
-- deletes after its grace, so a query already reading them finishes.
-- Whether a build is wanted is pack_work's `index` mark, beside repack's and reclaim's (one pack job
-- at a time). `asked_at`: when a query last asked for a build, so a busy page asks at most once per
-- SEARCH_ASK_MS.
CREATE TABLE code_index (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  indexed TEXT,
  segments TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER,
  stats TEXT,
  asked_at INTEGER
);

-- Commit search's index (search/commits-ops.ts): HEAD's branch's history, walked from its tip a
-- page at a time. A commit is kept whole (its message and signatures), so a result page is read
-- here, with no call. Commits that leave the branch stay searchable.
CREATE TABLE commit_index (
  id INTEGER PRIMARY KEY,
  oid TEXT NOT NULL UNIQUE,
  tree TEXT NOT NULL,
  -- JSON array of the parents' ids.
  parents TEXT NOT NULL,
  author_name TEXT NOT NULL,
  author_email TEXT NOT NULL,
  author_date INTEGER NOT NULL,
  committer_name TEXT NOT NULL,
  committer_email TEXT NOT NULL,
  committer_date INTEGER NOT NULL,
  message TEXT NOT NULL
);

CREATE INDEX commit_index_committer_date ON commit_index (committer_date);

CREATE INDEX commit_index_author_date ON commit_index (author_date);

CREATE TRIGGER commit_index_ai AFTER INSERT ON commit_index BEGIN
  INSERT INTO commits_fts (rowid, message) VALUES (new.id, new.message);
END;

CREATE VIRTUAL TABLE commits_fts USING fts5(
  message,
  content = 'commit_index',
  content_rowid = 'id',
  tokenize = 'unicode61 remove_diacritics 2'
);

-- Commit search's full-text pages at 64,000 bytes (the wiki's What-githost-may-cost, rule 1): FTS5 writes a row per
-- page of each segment, so at its default (4,050) a step of 250 commits of 16 KiB messages changed
-- 15,312 rows, and at 64,000 it changes 2,910 (commit-search.test.ts; the probe in the platform
-- notebook). New segments take it; the ones stored merge into them in time. A literal: FTS5 takes
-- an integer only.
INSERT INTO commits_fts (commits_fts, rank) VALUES ('pgsz', 64000);

-- The walk (one row): the tip whose history is indexed, and the walk in progress toward walk_tip,
-- its frontier the unindexed commits it still has to read from (a JSON array of ids).
CREATE TABLE commit_walk (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  indexed_tip TEXT,
  walk_tip TEXT,
  frontier TEXT NOT NULL DEFAULT '[]',
  -- A commit walk's failures, and when it may try again: 1 h, then 6 h, then 24 h, whatever pushes
  -- come meanwhile. A repository whose log the engine can't page (llvm's 410k commits, its log
  -- answering 422 after a whole-pack fill each time) was walked every five minutes, every try a 2
  -- GiB fill that fetches then waited on; a push that only moved the tip would have started another.
  failures INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER
);

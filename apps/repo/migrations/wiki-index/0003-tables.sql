-- A wiki's pages by what they say (wiki/wiki-index-ops.ts; program#442): one row a page, as the
-- default branch has it, and its full-text index, which knows a word's forms ("deploying" finds
-- "deploy"). Derived from git: a search brings it up to the branch's tip before it reads it, so it's
-- never exported.
CREATE TABLE wiki_pages (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  blob TEXT NOT NULL,
  title TEXT NOT NULL,
  -- The page's Markdown; empty for a page too long to index, found by its title alone.
  body TEXT NOT NULL
);

CREATE TRIGGER wiki_pages_ai AFTER INSERT ON wiki_pages BEGIN
  INSERT INTO wiki_pages_fts (rowid, title, body) VALUES (new.id, new.title, new.body);
END;

CREATE TRIGGER wiki_pages_ad AFTER DELETE ON wiki_pages BEGIN
  INSERT INTO wiki_pages_fts (wiki_pages_fts, rowid, title, body)
  VALUES ('delete', old.id, old.title, old.body);
END;

CREATE TRIGGER wiki_pages_share_ai AFTER INSERT ON wiki_pages BEGIN
  INSERT INTO wiki_share_out (path, blob) VALUES (new.path, new.blob)
  ON CONFLICT (path) DO UPDATE SET blob = excluded.blob;
END;

CREATE TRIGGER wiki_pages_share_ad AFTER DELETE ON wiki_pages BEGIN
  INSERT INTO wiki_share_out (path, blob) VALUES (old.path, NULL)
  ON CONFLICT (path) DO UPDATE SET blob = NULL;
END;

CREATE VIRTUAL TABLE wiki_pages_fts USING fts5(
  title,
  body,
  content = 'wiki_pages',
  content_rowid = 'id',
  tokenize = 'porter unicode61 remove_diacritics 2'
);

-- The index's pages at 64,000 bytes, not FTS5's default 4,050 (program#442; row-meter's probe of
-- FTS5's rows): a wiki page is long text, up to 256 KiB, and FTS5 writes a row for each page of a
-- segment, so a page indexed at the default size wrote tens of rows where this writes about ten.
-- 64000 is a literal on purpose: FTS5 refuses a REAL, which a bound number from JavaScript
-- arrives as.
INSERT INTO wiki_pages_fts (wiki_pages_fts, rank) VALUES ('pgsz', 64000);

-- The commit the rows are whole at (one row), none before the first time they were.
CREATE TABLE wiki_indexed (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  tip TEXT NOT NULL,
  -- The wiki has more files than one read lists: the pages past it aren't here.
  truncated INTEGER NOT NULL
);

-- What the wiki still has to hand its repository for searches across wikis (program#442): a row a
-- page whose file changed or went since the repository last took it, kept by triggers in the
-- transaction that changes the index. `blob` is the page's as marked, null for one that's gone, so a
-- page marked again while it's being sent stays marked (wiki-index-ops.ts share).
CREATE TABLE wiki_share_out (
  path TEXT PRIMARY KEY,
  blob TEXT
);

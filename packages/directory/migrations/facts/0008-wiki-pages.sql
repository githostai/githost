-- Public repositories' wiki pages, for searches across wikis (githost/githost#385): a row a page, written
-- by its owner's Tenant (src/wiki-pages.ts), and its words in wiki_facts_fts. Words match as typed, as a
-- repository's do: no word forms, which one wiki's own index has.
CREATE TABLE wiki_facts (
  id INTEGER PRIMARY KEY,
  repo_id INTEGER NOT NULL,
  -- Its file in the wiki's repository, ending .md.
  path TEXT NOT NULL,
  -- How many words its title and text hold in the index, for wiki_facts_stats.
  tokens INTEGER NOT NULL,
  -- The commit that last changed the page, where that's known exactly; else null.
  updated_at INTEGER,
  updated_by INTEGER,
  UNIQUE (repo_id, path)
);

-- The title and up to 16,000 characters of text, rowid = wiki_facts.id.
CREATE VIRTUAL TABLE wiki_facts_fts USING fts5(title, text, tokenize = 'unicode61 remove_diacritics 2');

INSERT INTO wiki_facts_fts (wiki_facts_fts, rank) VALUES ('pgsz', 64000);

-- How many pages hold each word: one indexed lookup a word.
CREATE VIRTUAL TABLE wiki_facts_fts_v USING fts5vocab(wiki_facts_fts, 'row');

-- The store's pages, one row: how many, and how many words they hold.
CREATE TABLE wiki_facts_stats (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  docs INTEGER NOT NULL,
  tokens INTEGER NOT NULL
);

INSERT INTO wiki_facts_stats (id, docs, tokens) VALUES (1, 0, 0);

CREATE TRIGGER wiki_facts_ai AFTER INSERT ON wiki_facts BEGIN UPDATE wiki_facts_stats SET docs = docs + 1, tokens = tokens + new.tokens WHERE id = 1; END;

CREATE TRIGGER wiki_facts_au AFTER UPDATE OF tokens ON wiki_facts WHEN old.tokens <> new.tokens BEGIN UPDATE wiki_facts_stats SET tokens = tokens - old.tokens + new.tokens WHERE id = 1; END;

CREATE TRIGGER wiki_facts_ad AFTER DELETE ON wiki_facts BEGIN DELETE FROM wiki_facts_fts WHERE rowid = old.id; UPDATE wiki_facts_stats SET docs = docs - 1, tokens = tokens - old.tokens WHERE id = 1; END;

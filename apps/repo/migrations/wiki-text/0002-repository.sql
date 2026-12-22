-- Each page's repository is a word in the index beside its own, `r<repo_id>`, so a search finds the
-- pages of the repositories it names, whatever the rest hold. FTS5 can't add a column to a table, so
-- the pages move into a new one.
--
-- The copy is one step, as the owner's object starts. In plain SQLite, in memory on a laptop, pages of
-- about 9 KB took 0.3 seconds for 1,000 and 3 for 10,000 (89 MB). An owner nearing 100,000 pages would
-- need it done in steps, from the queue.
CREATE VIRTUAL TABLE wiki_words USING fts5(title, text, repo, tokenize = 'unicode61 remove_diacritics 2');
INSERT INTO wiki_words (wiki_words, rank) VALUES ('pgsz', 64000);
INSERT INTO wiki_words (rowid, title, text, repo)
  SELECT w.id, f.title, f.text, 'r' || w.repo_id
  FROM wiki_text w CROSS JOIN wiki_text_fts f ON f.rowid = w.id
  -- FTS5 takes rows much faster in this order than in the pages' own.
  ORDER BY w.id;
DROP TABLE wiki_text_fts;

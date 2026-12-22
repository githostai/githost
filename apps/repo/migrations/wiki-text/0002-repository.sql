-- Each page's repository is a word in the index beside its own, `r<repo_id>`, so a search finds the
-- pages of the repositories it names, whatever the rest hold. FTS5 can't add a column to a table, so
-- the pages move into a new one.
CREATE VIRTUAL TABLE wiki_words USING fts5(title, text, repo, tokenize = 'unicode61 remove_diacritics 2');
INSERT INTO wiki_words (wiki_words, rank) VALUES ('pgsz', 64000);
INSERT INTO wiki_words (rowid, title, text, repo)
  SELECT w.id, f.title, f.text, 'r' || w.repo_id
  FROM wiki_text w CROSS JOIN wiki_text_fts f ON f.rowid = w.id;
DROP TABLE wiki_text_fts;

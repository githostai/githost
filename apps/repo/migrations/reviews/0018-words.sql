-- Search's words for an issue or pull request in three columns, so in:body and in:comments can
-- match one of them (FTS5 can't add a column to reviews_fts). Each entry's rowid is its reviews
-- row's, as before. The titles come across from reviews_fts, which holds its own text, so search
-- by title goes on; the body and comments were one column there and can't be told apart, so
-- they start empty, and each entry's next review/upsert writes them (a retell of the Tenant's
-- repositories writes them all).
CREATE VIRTUAL TABLE reviews_words USING fts5(title, body, comments, tokenize = 'unicode61 remove_diacritics 2');

-- The FTS index's pages at 64000 bytes (architect's rule 1), as reviews_fts's were.
INSERT INTO reviews_words (reviews_words, rank) VALUES ('pgsz', 64000);

INSERT INTO reviews_words (rowid, title, body, comments) SELECT rowid, title, '', '' FROM reviews_fts;

DROP TABLE reviews_fts;

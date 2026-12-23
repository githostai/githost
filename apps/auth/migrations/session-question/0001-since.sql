-- Since when a question the session's own plugin sent waits for somebody (githost/githost#841, the question
-- aspect). Beside `asking`, which is its runner's word for the same, so neither clears the other's. Null: none.
ALTER TABLE Session ADD COLUMN questionSince INTEGER;

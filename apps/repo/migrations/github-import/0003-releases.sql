-- Releases come with a copy too (githost#605).
-- 1 once their list was read to its end: a copy made before they came can go on for them.
ALTER TABLE github_import ADD COLUMN releases INTEGER NOT NULL DEFAULT 0;

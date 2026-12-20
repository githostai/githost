-- The repo-topics aspect, version 1: the repository's topics, a column of the repo aspect's row, as GitHub keeps them: a JSON array of
-- lowercase names, in the order they were given. Empty until somebody sets them.
ALTER TABLE repo ADD COLUMN topics TEXT NOT NULL DEFAULT '[]';

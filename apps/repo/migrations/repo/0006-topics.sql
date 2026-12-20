-- The repo aspect, version 6: the repository's topics, as GitHub keeps them: a JSON array of
-- lowercase names, in the order they were given. Empty until somebody sets them.
ALTER TABLE repo ADD COLUMN topics TEXT NOT NULL DEFAULT '[]';

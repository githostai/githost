-- Which of a repository's owners a row is from: the epoch of the stream that feeds its Tenant, which
-- every transfer raises. A higher one wins whatever the versions say, so a Tenant the repository has
-- left can't write over the one it went to. A row from before has 0, as a repository never moved does.
ALTER TABLE repo_facts ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0;

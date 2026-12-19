-- The last count of pushed bytes heard from the repository (repo/facts pushedBytes), in `bytes` already.
ALTER TABLE usage_repos ADD COLUMN heard INTEGER NOT NULL DEFAULT 0;

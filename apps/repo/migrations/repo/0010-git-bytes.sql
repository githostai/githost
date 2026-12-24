-- The repo aspect, version 10 (githost/githost#44): git_bytes, the size of its git data, which GitHub's `size`
-- says: every listed pack a clone may have, a fork's borrowed ones with them. Hidden ones aren't in it, since any
-- reader sees it. stored_bytes beside it is what its owner pays for. Kept by RepoSql.addStoredPacks, and filled in for a repository made before it by stored/3.
ALTER TABLE repo ADD COLUMN git_bytes INTEGER NOT NULL DEFAULT 0;

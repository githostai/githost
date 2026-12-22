-- Every account this repository has belonged to and moved from. The log keeps a move for 90 days and the
-- directory a redirect until the old name is taken again, so neither can say it for good. Its workflows
-- may still name an old owner, and a call of one is refused, not read from whoever has that name on
-- github.com (ci/ci-called-ops.ts). Moves before this table are in the directory's redirects alone.
CREATE TABLE repo_past_owners (owner_id INTEGER PRIMARY KEY) WITHOUT ROWID;

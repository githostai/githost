-- The public repositories by when each was pushed to: what a list takes from them, newest first, without
-- reading past those that aren't (directory-sql.ts selectReadable).
CREATE INDEX repos_public_by_pushed ON repos (pushed_at, repo_id) WHERE visibility = 'public';

-- The repositories whose default branch is failing, by when each was pushed to: what the owner's Home asks for, at a
-- row for each it takes, however many repositories pass (directory-sql.ts selectFailing).
-- Checks that aren't JSON count as not known, as null does, so no row's value can stop the index being made.
CREATE INDEX repos_failing_by_pushed ON repos (pushed_at, repo_id)
  WHERE archived = 0 AND CASE WHEN json_valid(checks) THEN json_extract(checks, '$.state') END = 'failing';

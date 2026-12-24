-- The repositories whose default branch is failing, by when each was pushed to: what the owner's Home asks for, at a
-- row for each it takes, however many repositories pass (directory-sql.ts selectFailing).
CREATE INDEX repos_failing_by_pushed ON repos (pushed_at, repo_id)
  WHERE archived = 0 AND json_extract(checks, '$.state') = 'failing';

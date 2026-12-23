-- A comment pinned to the top of its issue or pull request: when, and by whom; null until pinned.
ALTER TABLE issue_comments ADD COLUMN pinned_at INTEGER;

ALTER TABLE issue_comments ADD COLUMN pinned_by INTEGER;

-- An issue's page asks for its pinned comments each time: only those are in it.
CREATE INDEX issue_comments_pinned ON issue_comments (number, created_at, comment_id) WHERE pinned_at IS NOT NULL;

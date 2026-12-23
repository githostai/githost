-- The repository's comments by when each last changed (GET /issues/comments?sort=updated), newest or oldest
-- first: a page is an index range. comment-order.ts writes the same expression.
CREATE INDEX issue_comments_changed ON issue_comments (COALESCE(updated_at, created_at), comment_id)
  WHERE deleted_at IS NULL;

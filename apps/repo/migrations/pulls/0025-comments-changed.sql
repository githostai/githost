-- The repository's line comments by when each last changed (GET /pulls/comments?sort=updated), newest or
-- oldest first: a page is an index range. comment-order.ts writes the same expression.
CREATE INDEX review_comments_changed ON review_comments (COALESCE(updated_at, created_at), comment_id)
  WHERE deleted_at IS NULL;

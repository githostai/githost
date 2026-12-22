-- Who wrote a line comment, as they stood then: their act, as a review and an issue's comment keep theirs
-- (githost#127). Null for what was written before this.
ALTER TABLE review_comments ADD COLUMN act INTEGER;

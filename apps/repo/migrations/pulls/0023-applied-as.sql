-- The commit a line comment's suggestion went in as (#816); null where it hasn't, or did before this. Not a
-- root: nothing keeps the commit for it, so after a force push it may be gone.
ALTER TABLE review_comments ADD COLUMN applied_oid TEXT;

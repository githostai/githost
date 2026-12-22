-- Who opened an issue or wrote a comment, as they stood then: their act (migrations/acts), which keeps the
-- session an agent wrote it in, so a reader can go back to where it was decided (githost#127). The act's row is
-- already written for the event, so this is one integer. A pull request's own is on its row in `pulls`. Null for
-- what was written before this, whose session nothing kept.
ALTER TABLE issues ADD COLUMN act INTEGER;
ALTER TABLE issue_comments ADD COLUMN act INTEGER;

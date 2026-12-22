-- Whether each repository has issues on, as repo/facts carries it, for a list of an owner's repositories
-- to say. On until its repository says otherwise, as a new repository is.
ALTER TABLE repos ADD COLUMN has_issues INTEGER NOT NULL DEFAULT 1;

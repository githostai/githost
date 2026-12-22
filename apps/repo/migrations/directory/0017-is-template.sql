-- Whether each repository is a template, as repo/facts carries it: for a list of an owner's repositories
-- to say, and for the templates a new one can start from, by name. None is until its repository says so.
ALTER TABLE repos ADD COLUMN is_template INTEGER NOT NULL DEFAULT 0;
CREATE INDEX repos_templates ON repos (name_lc, repo_id) WHERE is_template = 1;

-- An organization's Actions variables (GitHub's /orgs/:org/actions/variables), in the keys object its
-- Actions secrets are in (`o<accountId>`). A value is configuration, in clear, as GitHub answers it.
CREATE TABLE org_variables (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  -- Which of its repositories read it: every one, the private ones, or those in org_variables_selected.
  visibility TEXT NOT NULL CHECK (visibility IN ('all', 'private', 'selected')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Removed, and renamed, with its variable, in the same transaction (org-variables-sql.ts).
CREATE TABLE org_variables_selected (
  name TEXT NOT NULL,
  repo_id INTEGER NOT NULL,
  PRIMARY KEY (name, repo_id)
) WITHOUT ROWID;

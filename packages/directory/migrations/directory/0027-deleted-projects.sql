-- Deleted Projects, kept for a restore (githost/githost#885): a Project's row here while it's deleted, moved
-- out of `projects` and back by the Project itself (src/projects.ts setDeleted, setListing), so every list,
-- count and name reads `projects` and finds only those that are there. Its project_links and project_teams
-- stay where they are: whatever lists them joins `projects`. A row goes when its Project does, for good.
CREATE TABLE deleted_projects (
  id INTEGER PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER NOT NULL,
  -- Who deleted it: a person's or an agent's account id.
  deleted_by INTEGER NOT NULL
) STRICT;

CREATE UNIQUE INDEX deleted_projects_number ON deleted_projects (owner_id, number);

CREATE INDEX deleted_projects_owner ON deleted_projects (owner_id, deleted_at, id);

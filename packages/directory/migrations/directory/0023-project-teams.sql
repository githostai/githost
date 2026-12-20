-- Which of an organization's teams each of its Projects gives a role, copied by the Project as it
-- changes them (projects-ops.ts updateTeamCollaborators), so a team's page lists its Projects in one
-- read. The Project holds the grant and judges access by its own copy; this one only lists. Team ids
-- are the organization's own, so the key carries the owner. A deleted team's rows list nothing,
-- since its page is gone, and stay among each Project's at most 100; a deleted Project's go with it
-- (releaseProject).
CREATE TABLE project_teams (
  owner_id INTEGER NOT NULL,
  team_id INTEGER NOT NULL,
  project_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('read', 'write', 'admin')),
  PRIMARY KEY (owner_id, team_id, project_id)
);

CREATE INDEX project_teams_project ON project_teams (project_id);

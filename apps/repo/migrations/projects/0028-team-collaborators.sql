-- A Project's teams (GitHub's Manage access, Teams): one of its organization's teams given a role
-- here. A member of the team holds at least that role, as a person, never as an agent. The team's
-- members are its Tenant's: the standing call answers which of these teams the caller is in
-- (projects-ops.ts roleOf). A team that's deleted leaves its row here granting nothing, since a team
-- id is never given out again, and the access page lists only the organization's teams that exist.
-- Such rows stay among the Project's at most MAX_TEAM_COLLABORATORS: nothing here grows with teams.
CREATE TABLE team_collaborators (
  team_id INTEGER PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('read', 'write', 'admin')),
  updated_at INTEGER NOT NULL
);

-- A team's role, given, changed or taken away: an entry in the audit log beside a person's, in the
-- act that changed it (AuditSql.act), so none goes unrecorded.
CREATE TRIGGER audit_team_collaborators_ai AFTER INSERT ON team_collaborators BEGIN
  INSERT INTO audit_entry SELECT 'role', 'team', new.team_id, 'project', id, NULL,
    json_object('role', new.role) FROM project;
END;

CREATE TRIGGER audit_team_collaborators_au AFTER UPDATE ON team_collaborators WHEN old.role IS NOT new.role BEGIN
  INSERT INTO audit_entry SELECT 'role', 'team', new.team_id, 'project', id,
    json_object('role', old.role), json_object('role', new.role) FROM project;
END;

CREATE TRIGGER audit_team_collaborators_ad AFTER DELETE ON team_collaborators BEGIN
  INSERT INTO audit_entry SELECT 'role', 'team', old.team_id, 'project', id,
    json_object('role', old.role), NULL FROM project;
END;

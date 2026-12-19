-- Failed sends of the copies in a row, which set the wait before the next.
CREATE TABLE audit_send (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  failed INTEGER NOT NULL
);

-- The audit log's entries for who holds a role on this Project (@githost/lib/audit): written by these
-- triggers, so no collaborator is given, changed or taken away without one. A change made with no act
-- in force (AuditSql.act) fails. Copies go to the owner's Tenant (projects-audit.ts).
CREATE TRIGGER audit_collaborators_ai AFTER INSERT ON collaborators BEGIN
  INSERT INTO audit_entry SELECT 'role', 'account', new.account_id, 'project', id, NULL,
    json_object('role', new.role) FROM project;
  INSERT INTO audit_name VALUES ('account', new.account_id, new.login, new.updated_at);
END;

CREATE TRIGGER audit_collaborators_au AFTER UPDATE ON collaborators WHEN old.role IS NOT new.role BEGIN
  INSERT INTO audit_entry SELECT 'role', 'account', new.account_id, 'project', id,
    json_object('role', old.role), json_object('role', new.role) FROM project;
END;

CREATE TRIGGER audit_collaborators_ad AFTER DELETE ON collaborators BEGIN
  INSERT INTO audit_entry SELECT 'role', 'account', old.account_id, 'project', id,
    json_object('role', old.role), NULL FROM project;
END;

-- What every member of the owning organization may do on this Project, changed: an entry beside the
-- collaborators', in the act that changed it.
CREATE TRIGGER audit_project_base_au AFTER UPDATE OF base_role ON project WHEN old.base_role IS NOT new.base_role BEGIN
  INSERT INTO audit_entry VALUES ('base-role', 'everyone', new.owner_id, 'project', new.id,
    CASE WHEN old.base_role = 'none' THEN NULL ELSE json_object('role', old.base_role) END,
    CASE WHEN new.base_role = 'none' THEN NULL ELSE json_object('role', new.base_role) END);
END;

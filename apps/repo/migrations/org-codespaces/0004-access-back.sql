-- Org codespaces, version 4: a role given asks again too, as one taken away does (githost/program#474), so a
-- codespace whose person's access ended is theirs again as soon as it's back.
CREATE TRIGGER org_codespaces_due_joined AFTER INSERT ON members
WHEN EXISTS (SELECT 1 FROM org_codespaces WHERE account_id = new.account_id AND seen = 1) BEGIN
  INSERT INTO org_codespaces_due (what, id) VALUES ('person', new.account_id)
    ON CONFLICT DO UPDATE SET after = 0, mark = mark + 1;
END;
CREATE TRIGGER org_codespaces_due_given AFTER INSERT ON access
WHEN EXISTS (SELECT 1 FROM org_codespaces WHERE account_id = new.account_id AND seen = 1) BEGIN
  INSERT INTO org_codespaces_due (what, id) VALUES ('person', new.account_id)
    ON CONFLICT DO UPDATE SET after = 0, mark = mark + 1;
END;
CREATE TRIGGER org_codespaces_due_team_joined AFTER INSERT ON team_members
WHEN EXISTS (SELECT 1 FROM org_codespaces WHERE account_id = new.account_id AND seen = 1) BEGIN
  INSERT INTO org_codespaces_due (what, id) VALUES ('person', new.account_id)
    ON CONFLICT DO UPDATE SET after = 0, mark = mark + 1;
END;
CREATE TRIGGER org_codespaces_due_team_given AFTER INSERT ON team_grants
WHEN EXISTS (SELECT 1 FROM org_codespaces WHERE repo_id = new.repo_id) BEGIN
  INSERT INTO org_codespaces_due (what, id) VALUES ('repo', new.repo_id)
    ON CONFLICT DO UPDATE SET after = 0, mark = mark + 1;
END;
CREATE TRIGGER org_codespaces_due_base_given AFTER UPDATE OF role ON base
WHEN old.role IS NULL AND new.role IS NOT NULL
  AND EXISTS (SELECT 1 FROM org_codespaces WHERE seen = 1) BEGIN
  INSERT INTO org_codespaces_due (what, id) VALUES ('all', 0)
    ON CONFLICT DO UPDATE SET after = 0, mark = mark + 1;
END;

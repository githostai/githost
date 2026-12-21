-- An agent brought to a repository by its own person, who writes there and doesn't administer it
-- (githost/githost#648): that person's id, or null for every other row. giver_root keeps its meaning. An
-- administrator's role clears it. Nothing to fill: no row was brought before this.
ALTER TABLE access ADD COLUMN brought_by INTEGER;

-- How many agents one person brought to one repository (at most 20), and the organization's "how many, and whose".
CREATE INDEX access_brought ON access (brought_by, repo_id) WHERE brought_by IS NOT NULL;

-- The audit log says who brought it, beside the role, and only where someone did: every other entry reads as before.
DROP TRIGGER audit_access_ai;
CREATE TRIGGER audit_access_ai AFTER INSERT ON access BEGIN
  INSERT INTO audit_entry VALUES ('role', 'account', new.account_id, 'repository', new.repo_id, NULL,
    json_patch(json_object('role', new.role, 'refs', json(new.refs), 'paths', json(new.paths)),
      CASE WHEN new.brought_by IS NULL THEN '{}' ELSE json_object('broughtBy', new.brought_by) END));
END;

DROP TRIGGER audit_access_au;
CREATE TRIGGER audit_access_au AFTER UPDATE ON access
WHEN old.role IS NOT new.role OR old.refs IS NOT new.refs OR old.paths IS NOT new.paths
  OR old.brought_by IS NOT new.brought_by BEGIN
  INSERT INTO audit_entry VALUES ('role', 'account', new.account_id, 'repository', new.repo_id,
    json_patch(json_object('role', old.role, 'refs', json(old.refs), 'paths', json(old.paths)),
      CASE WHEN old.brought_by IS NULL THEN '{}' ELSE json_object('broughtBy', old.brought_by) END),
    json_patch(json_object('role', new.role, 'refs', json(new.refs), 'paths', json(new.paths)),
      CASE WHEN new.brought_by IS NULL THEN '{}' ELSE json_object('broughtBy', new.brought_by) END));
END;

DROP TRIGGER audit_access_ad;
CREATE TRIGGER audit_access_ad AFTER DELETE ON access BEGIN
  INSERT INTO audit_entry VALUES ('role', 'account', old.account_id, 'repository', old.repo_id,
    json_patch(json_object('role', old.role, 'refs', json(old.refs), 'paths', json(old.paths)),
      CASE WHEN old.brought_by IS NULL THEN '{}' ELSE json_object('broughtBy', old.brought_by) END), NULL);
END;

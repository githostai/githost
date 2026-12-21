-- Org codespaces, version 1: who may use codespaces on an organization's private and internal
-- repositories (GitHub's codespaces access). An aspect of its own, after reach, whose `logins` it watches.

-- One row once an owner has chosen; none: everyone with access to a repository may.
CREATE TABLE codespaces_access (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  visibility TEXT NOT NULL CHECK (visibility IN (
    'disabled', 'selected_members', 'all_members', 'all_members_and_outside_collaborators'
  ))
) STRICT;

-- The people chosen, who count only while visibility is 'selected_members' and stay here through the
-- others. At most MAX_CHOSEN (org-codespaces.ts).
CREATE TABLE codespaces_users (
  account_id INTEGER PRIMARY KEY
) STRICT;

-- `logins` holds a row for as long as someone is a member or has a role on a repository here (reach 0022),
-- so whoever has nothing left here is chosen no more, and being added back doesn't choose them again.
CREATE TRIGGER codespaces_users_gone AFTER DELETE ON logins BEGIN
  DELETE FROM codespaces_users WHERE account_id = old.account_id;
END;

-- The audit log's entries (@githost/lib/audit). The first choice is a change from what no row means.
CREATE TRIGGER audit_codespaces_access_ai AFTER INSERT ON codespaces_access
WHEN new.visibility <> 'all_members_and_outside_collaborators' BEGIN
  INSERT INTO audit_entry SELECT 'codespaces', 'everyone', tenant_id, 'organization', tenant_id,
    json_object('visibility', 'all_members_and_outside_collaborators'),
    json_object('visibility', new.visibility) FROM tenant;
END;

CREATE TRIGGER audit_codespaces_access_au AFTER UPDATE ON codespaces_access
WHEN old.visibility <> new.visibility BEGIN
  INSERT INTO audit_entry SELECT 'codespaces', 'everyone', tenant_id, 'organization', tenant_id,
    json_object('visibility', old.visibility), json_object('visibility', new.visibility) FROM tenant;
END;

CREATE TRIGGER audit_codespaces_users_ai AFTER INSERT ON codespaces_users BEGIN
  INSERT INTO audit_entry SELECT 'codespaces', 'account', new.account_id, 'organization', tenant_id,
    NULL, json_object('chosen', json('true')) FROM tenant;
END;

CREATE TRIGGER audit_codespaces_users_ad AFTER DELETE ON codespaces_users BEGIN
  INSERT INTO audit_entry SELECT 'codespaces', 'account', old.account_id, 'organization', tenant_id,
    json_object('chosen', json('true')), NULL FROM tenant;
END;

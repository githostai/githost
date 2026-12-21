-- The audit log's entries for the repository's Actions secrets (@githost/lib/audit): written by these
-- triggers, so none is set or removed unrecorded, and one with no act in force fails. A secret has no id but
-- its name, so its entries hold the name. Never its value: a new one shows as a new `updatedAt`.
CREATE TRIGGER audit_ci_secrets_ai AFTER INSERT ON ci_secrets BEGIN
  INSERT INTO audit_entry SELECT 'secret', NULL, NULL, 'repository', repo_id, NULL,
    json_object('name', new.name, 'for', 'actions', 'updatedAt', new.updated_at) FROM repo;
END;

CREATE TRIGGER audit_ci_secrets_au AFTER UPDATE ON ci_secrets BEGIN
  INSERT INTO audit_entry SELECT 'secret', NULL, NULL, 'repository', repo_id,
    json_object('name', old.name, 'for', 'actions', 'updatedAt', old.updated_at),
    json_object('name', new.name, 'for', 'actions', 'updatedAt', new.updated_at) FROM repo;
END;

CREATE TRIGGER audit_ci_secrets_ad AFTER DELETE ON ci_secrets BEGIN
  INSERT INTO audit_entry SELECT 'secret', NULL, NULL, 'repository', repo_id,
    json_object('name', old.name, 'for', 'actions', 'updatedAt', old.updated_at), NULL FROM repo;
END;

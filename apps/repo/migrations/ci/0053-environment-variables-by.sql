-- Who last changed each of an environment's variables, as 0048 keeps it for its secrets. Null: not known, from
-- before this was kept. `updated_by_at` is the `updated_at` that person belongs to.
ALTER TABLE ci_environment_variables ADD COLUMN updated_by INTEGER;
ALTER TABLE ci_environment_variables ADD COLUMN updated_by_at INTEGER;

-- And who set, changed and removed each, in the audit log, as an environment's secrets have it (0044). Never the
-- value: it isn't secret, but the log is kept for longer than the value is.
CREATE TRIGGER audit_ci_environment_variables_ai AFTER INSERT ON ci_environment_variables BEGIN
  INSERT INTO audit_entry SELECT 'variable', NULL, NULL, 'repository', repo_id, NULL,
    json_object('name', new.name, 'environment', new.environment, 'updatedAt', new.updated_at) FROM repo;
END;

CREATE TRIGGER audit_ci_environment_variables_au AFTER UPDATE ON ci_environment_variables BEGIN
  INSERT INTO audit_entry SELECT 'variable', NULL, NULL, 'repository', repo_id,
    json_object('name', old.name, 'environment', old.environment, 'updatedAt', old.updated_at),
    json_object('name', new.name, 'environment', new.environment, 'updatedAt', new.updated_at) FROM repo;
END;

CREATE TRIGGER audit_ci_environment_variables_ad AFTER DELETE ON ci_environment_variables BEGIN
  INSERT INTO audit_entry SELECT 'variable', NULL, NULL, 'repository', repo_id,
    json_object('name', old.name, 'environment', old.environment, 'updatedAt', old.updated_at), NULL FROM repo;
END;

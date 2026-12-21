-- The pushhooks aspect, version 17: which of the repository's Actions secrets its mods may send, and
-- to which origins (githost#733). A row is an administrator's grant, never a value: the value stays
-- the Actions secret's, sealed in ci_secrets. Its audit entries say so, as an Actions secret's do.
CREATE TABLE push_hook_secrets (
  name TEXT PRIMARY KEY,
  origins TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TRIGGER audit_push_hook_secrets_ai AFTER INSERT ON push_hook_secrets BEGIN
  INSERT INTO audit_entry SELECT 'secret', NULL, NULL, 'repository', repo_id, NULL,
    json_object('name', new.name, 'for', 'mods', 'origins', json(new.origins), 'updatedAt', new.updated_at) FROM repo;
END;

CREATE TRIGGER audit_push_hook_secrets_au AFTER UPDATE ON push_hook_secrets BEGIN
  INSERT INTO audit_entry SELECT 'secret', NULL, NULL, 'repository', repo_id,
    json_object('name', old.name, 'for', 'mods', 'origins', json(old.origins), 'updatedAt', old.updated_at),
    json_object('name', new.name, 'for', 'mods', 'origins', json(new.origins), 'updatedAt', new.updated_at) FROM repo;
END;

CREATE TRIGGER audit_push_hook_secrets_ad AFTER DELETE ON push_hook_secrets BEGIN
  INSERT INTO audit_entry SELECT 'secret', NULL, NULL, 'repository', repo_id,
    json_object('name', old.name, 'for', 'mods', 'origins', json(old.origins), 'updatedAt', old.updated_at), NULL FROM repo;
END;

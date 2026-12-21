-- The audit log's entries for the repository's mods (@githost/lib/audit): written by these triggers when the
-- registered register.ts is another one, so none lands or goes unrecorded, and one with no act in force fails.
-- By whoever landed it, who answers for its hooks. `file` is its blob, and `permissions` what it says its mods may
-- do (null: the default). A push that changed only `.githost/`'s other files writes none.
CREATE TRIGGER audit_push_hook_registration_ai AFTER INSERT ON push_hook_registration
WHEN new.bundle IS NOT NULL BEGIN
  INSERT INTO audit_entry SELECT 'mods', NULL, NULL, 'repository', repo_id, NULL,
    json_object('file', new.bundle, 'permissions', json(new.permissions),
      'commit', json_extract(new.landing, '$.new'), 'pull', json_extract(new.landing, '$.pull')) FROM repo;
END;

CREATE TRIGGER audit_push_hook_registration_au AFTER UPDATE ON push_hook_registration
WHEN old.bundle IS NOT new.bundle BEGIN
  INSERT INTO audit_entry SELECT 'mods', NULL, NULL, 'repository', repo_id,
    iif(old.bundle IS NULL, NULL, json_object('file', old.bundle, 'permissions', json(old.permissions),
      'commit', json_extract(old.landing, '$.new'), 'pull', json_extract(old.landing, '$.pull'))),
    iif(new.bundle IS NULL, NULL, json_object('file', new.bundle, 'permissions', json(new.permissions),
      'commit', json_extract(new.landing, '$.new'), 'pull', json_extract(new.landing, '$.pull'))) FROM repo;
END;

CREATE TRIGGER audit_push_hook_registration_ad AFTER DELETE ON push_hook_registration
WHEN old.bundle IS NOT NULL BEGIN
  INSERT INTO audit_entry SELECT 'mods', NULL, NULL, 'repository', repo_id,
    json_object('file', old.bundle, 'permissions', json(old.permissions),
      'commit', json_extract(old.landing, '$.new'), 'pull', json_extract(old.landing, '$.pull')), NULL FROM repo;
END;

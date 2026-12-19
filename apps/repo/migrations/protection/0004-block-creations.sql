-- block_creations: what each saved rule does today, written down. A rule refused a new branch exactly
-- when it asked for pull requests: its `reviews` is anything but null, and a rule without the key
-- takes the migrated rule's, which asks for one. Text that isn't JSON is left as it is.
-- Nobody changes a rule here, so the audit log gets no entry: its trigger, which refuses a change made
-- with no act in force, as a migration is, stands aside meanwhile and comes back as it was (version 2).
DROP TRIGGER audit_protection_au;
UPDATE protection
SET rule = json_set(rule, '$.blockCreations',
  json(CASE WHEN json_type(rule, '$.reviews') = 'null' THEN 'false' ELSE 'true' END))
WHERE CASE WHEN json_valid(rule) THEN json_type(rule, '$.blockCreations') IS NULL ELSE 0 END;
CREATE TRIGGER audit_protection_au AFTER UPDATE ON protection WHEN old.rule IS NOT new.rule BEGIN
  INSERT INTO audit_entry SELECT 'rule', NULL, NULL, 'repository', repo_id,
    json_object('pattern', old.pattern, 'rule', json(CASE WHEN old.rule IS NULL THEN NULL
      ELSE json_set(old.rule, '$.bypassTeams', json((SELECT json_group_array(json_extract(value, '$.id'))
        FROM json_each(old.rule, '$.bypassTeams')))) END)),
    json_object('pattern', new.pattern, 'rule', json(CASE WHEN new.rule IS NULL THEN NULL
      ELSE json_set(new.rule, '$.bypassTeams', json((SELECT json_group_array(json_extract(value, '$.id'))
        FROM json_each(new.rule, '$.bypassTeams')))) END))
    FROM repo;
END;

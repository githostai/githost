-- The pushhooks aspect, version 21: a repository's mods, each in a file of its own (githost#573), in place of
-- the one registration a repository had. The file it had goes on as the mod `register.ts`, with who landed it
-- and its code, until it's moved to .githost/mods/ or deleted.

-- The mods registered from the default branch's .githost/mods/, one row a file, at most MODS_MAX. A row is
-- written in the transaction of the update that added or changed its file, and gone in that of the one that
-- took it out. `code` is last, so reading the matchers never reads through it.
CREATE TABLE push_hook_mods (
  -- `triage.ts`.
  file TEXT PRIMARY KEY,
  -- Its blob.
  bundle TEXT NOT NULL,
  -- Its hooks' matchers (JSON), each named by its file and its own name: `triage/unanswered`.
  hooks TEXT NOT NULL,
  -- What it declares it may do (JSON); null: nothing, and the default holds.
  permissions TEXT,
  -- The act that landed this version of it (acts): who answers for its hooks.
  act INTEGER NOT NULL,
  -- What landed it: the ref's move, and the pull request if one did (JSON, Landing).
  landing TEXT NOT NULL,
  at INTEGER NOT NULL,
  -- Its stripped JavaScript.
  code TEXT NOT NULL
);

-- A registration without a file is a repository whose .githost/ had none: no mod.
INSERT INTO push_hook_mods (file, bundle, hooks, permissions, act, landing, at, code)
  SELECT 'register.ts', bundle,
    (SELECT json_group_array(json_remove(json_set(h.value, '$.name', 'register/' || json_extract(h.value, '$.name')), '$.module'))
       FROM json_each(r.hooks) h),
    permissions, act, COALESCE(landing, '{"ref":"","old":"","new":"","pull":null}'), at, code
  FROM push_hook_registration r
  WHERE bundle IS NOT NULL AND code IS NOT NULL;

DROP TABLE push_hook_registration;

-- A hook is named with its file's name before its own everywhere it's counted or recorded, so its counts, its
-- schedule and its runs stay with it.
UPDATE push_hook_runs SET hook = 'register/' || hook;
UPDATE push_hook_schedules SET hook = 'register/' || hook;
UPDATE push_hook_wakes SET hook = 'register/' || hook;
UPDATE push_hook_spent SET hook = 'register/' || hook;
UPDATE push_hook_starts SET hook = 'register/' || hook;
UPDATE push_hook_calls SET hook = 'register/' || hook;
UPDATE push_hook_rates SET hook = 'register/' || hook;

-- What waits to run is that file's too, by itself or as a step of a group, so nothing that happened before this
-- goes unheard.
UPDATE actor_queue SET payload = CASE json_extract(payload, '$.type')
      WHEN 'pushhooks/event' THEN json_set(payload, '$.file', 'register.ts')
      WHEN 'pushhooks/schedule' THEN json_set(payload, '$.file', 'register.ts', '$.due', json((
        SELECT json_group_array(json_set(d.value, '$.hook', 'register/' || json_extract(d.value, '$.hook')) ORDER BY d.key)
          FROM json_each(payload, '$.due') d)))
      WHEN 'pushhooks/landed' THEN json_set(json_remove(payload, '$.bundle'), '$.mods',
        json_array(json_object('file', 'register.ts', 'bundle', json_extract(payload, '$.bundle'))))
      ELSE json_set(payload, '$.hook', 'register/' || json_extract(payload, '$.hook'))
    END
  WHERE type IN ('pushhooks/event', 'pushhooks/schedule', 'pushhooks/landed', 'pushhooks/effects', 'pushhooks/start');
UPDATE actor_queue SET payload = json_object('steps', json((
    SELECT json_group_array(json(CASE WHEN json_extract(s.value, '$.message.type') IN ('pushhooks/event', 'pushhooks/schedule', 'pushhooks/landed', 'pushhooks/effects', 'pushhooks/start')
      THEN json_set(s.value, '$.message', json(CASE json_extract(json_extract(s.value, '$.message'), '$.type')
      WHEN 'pushhooks/event' THEN json_set(json_extract(s.value, '$.message'), '$.file', 'register.ts')
      WHEN 'pushhooks/schedule' THEN json_set(json_extract(s.value, '$.message'), '$.file', 'register.ts', '$.due', json((
        SELECT json_group_array(json_set(d.value, '$.hook', 'register/' || json_extract(d.value, '$.hook')) ORDER BY d.key)
          FROM json_each(json_extract(s.value, '$.message'), '$.due') d)))
      WHEN 'pushhooks/landed' THEN json_set(json_remove(json_extract(s.value, '$.message'), '$.bundle'), '$.mods',
        json_array(json_object('file', 'register.ts', 'bundle', json_extract(json_extract(s.value, '$.message'), '$.bundle'))))
      ELSE json_set(json_extract(s.value, '$.message'), '$.hook', 'register/' || json_extract(json_extract(s.value, '$.message'), '$.hook'))
    END))
      ELSE s.value END) ORDER BY s.key)
    FROM json_each(actor_queue.payload, '$.steps') s)))
  WHERE type = 'queue/group' AND EXISTS (
    SELECT 1 FROM json_each(actor_queue.payload, '$.steps')
    WHERE json_extract(value, '$.message.type') IN ('pushhooks/event', 'pushhooks/schedule', 'pushhooks/landed', 'pushhooks/effects', 'pushhooks/start'));

-- The files that may use each secret (JSON): `["triage.ts"]`. A grant made to a repository's one file is that
-- file's.
ALTER TABLE push_hook_secrets ADD COLUMN mods TEXT NOT NULL DEFAULT '["register.ts"]';

DROP TRIGGER audit_push_hook_secrets_ai;
DROP TRIGGER audit_push_hook_secrets_au;
DROP TRIGGER audit_push_hook_secrets_ad;

CREATE TRIGGER audit_push_hook_secrets_ai AFTER INSERT ON push_hook_secrets BEGIN
  INSERT INTO audit_entry SELECT 'secret', NULL, NULL, 'repository', repo_id, NULL,
    json_object('name', new.name, 'for', 'mods', 'mods', json(new.mods), 'origins', json(new.origins), 'updatedAt', new.updated_at) FROM repo;
END;

CREATE TRIGGER audit_push_hook_secrets_au AFTER UPDATE ON push_hook_secrets BEGIN
  INSERT INTO audit_entry SELECT 'secret', NULL, NULL, 'repository', repo_id,
    json_object('name', old.name, 'for', 'mods', 'mods', json(old.mods), 'origins', json(old.origins), 'updatedAt', old.updated_at),
    json_object('name', new.name, 'for', 'mods', 'mods', json(new.mods), 'origins', json(new.origins), 'updatedAt', new.updated_at) FROM repo;
END;

CREATE TRIGGER audit_push_hook_secrets_ad AFTER DELETE ON push_hook_secrets BEGIN
  INSERT INTO audit_entry SELECT 'secret', NULL, NULL, 'repository', repo_id,
    json_object('name', old.name, 'for', 'mods', 'mods', json(old.mods), 'origins', json(old.origins), 'updatedAt', old.updated_at), NULL FROM repo;
END;

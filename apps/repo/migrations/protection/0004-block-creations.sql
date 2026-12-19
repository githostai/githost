-- block_creations: what each saved rule does today, written down. A rule refused a new branch exactly
-- when it asked for pull requests: its `reviews` is anything but null, and a rule without the key
-- takes the migrated rule's, which asks for one. Text that isn't JSON is left as it is.
UPDATE protection
SET rule = json_set(rule, '$.blockCreations',
  json(CASE WHEN json_type(rule, '$.reviews') = 'null' THEN 'false' ELSE 'true' END))
WHERE CASE WHEN json_valid(rule) THEN json_type(rule, '$.blockCreations') IS NULL ELSE 0 END;

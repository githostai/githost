-- When a secret's value was last saved, and by whom (githost#1072). `updated_at` and `updated_by` also move when somebody
-- chooses who gets it, and when githost renews a sign-in: after a leak, neither may pass for a new value.
ALTER TABLE codespaces_secrets ADD COLUMN value_at INTEGER;
ALTER TABLE codespaces_secrets ADD COLUMN value_by INTEGER;
-- The `version` those two are of. Where it isn't the secret's own, they aren't known: its value was replaced before they
-- were kept, or by a release that doesn't keep them.
ALTER TABLE codespaces_secrets ADD COLUMN value_version INTEGER;

-- `version` goes up with each new value and with nothing else, so the first is as old as its secret. Whoever changed the
-- secret last saved that value too, where nothing has changed since.
UPDATE codespaces_secrets SET value_version = 1, value_at = created_at,
  value_by = iif(updated_at = created_at, updated_by, NULL)
WHERE version = 1;

-- What that leaves unknown, the object's own log may have: the newest entry that brought a name to the version it's at.
-- Two kinds date nothing. One written as the log began says only what stood already. A restored value's is dated by the
-- restore; the secret's own `sealed_as` tells it, since a restore over another writes an entry that doesn't.
-- One pass over the level's entries, however many secrets there are, and past the saved keys': SQLite would take the
-- index by `origin` for this, and compares a column with an index's expression only once `+` drops its affinity.
UPDATE codespaces_secrets SET value_version = version, value_at = COALESCE(value_at, saved.at),
  value_by = COALESCE(value_by, saved.by_id)
FROM (
  SELECT json_extract(entry, '$.after.name') AS name, json_extract(entry, '$.after.version') AS to_version,
    json_extract(entry, '$.at') AS at, json_extract(entry, '$.by.id') AS by_id,
    json_extract(entry, '$.from.why') AS why, MAX(seq)
  FROM codespaces_level l CROSS JOIN audit_log INDEXED BY audit_log_on
  WHERE json_extract(entry, '$.on.kind') = +l.kind AND json_extract(entry, '$.on.id') = +l.id AND origin IS NULL
    AND json_extract(entry, '$.what') = 'secret' AND json_extract(entry, '$.after.name') IS NOT NULL
    AND json_extract(entry, '$.before.version') IS NOT json_extract(entry, '$.after.version')
  GROUP BY 1, 2
) AS saved
WHERE saved.name = codespaces_secrets.name AND saved.to_version = codespaces_secrets.version
  AND (value_at IS NULL OR value_by IS NULL)
  AND saved.why IS NOT 'already-there' AND sealed_as IS NULL;

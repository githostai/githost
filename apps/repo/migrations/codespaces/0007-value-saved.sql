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

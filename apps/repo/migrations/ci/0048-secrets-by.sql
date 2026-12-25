-- Who last saved each secret, for its owner's list of every key and secret (githost#1072). Null: before this was kept.
-- `updated_by_at` is the `updated_at` that person belongs to: where the two differ, a release that doesn't keep who has
-- saved the value since, and who did isn't known.
ALTER TABLE ci_secrets ADD COLUMN updated_by INTEGER;
ALTER TABLE ci_secrets ADD COLUMN updated_by_at INTEGER;
ALTER TABLE ci_environment_secrets ADD COLUMN updated_by INTEGER;
ALTER TABLE ci_environment_secrets ADD COLUMN updated_by_at INTEGER;

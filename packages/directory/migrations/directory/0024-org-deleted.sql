-- An organization deleted by an owner and still restorable (githost/githost#362): from deleted_at its
-- login resolves to nothing and none of its repositories is found, until restorable_until, when the
-- purge takes it. The row stays, so its login is held and its id still names it in history. auth's
-- org Account writes these and clears them on a restore (accounts.ts markOrgDeleted).
ALTER TABLE accounts ADD COLUMN deleted_at INTEGER;
ALTER TABLE accounts ADD COLUMN deleted_by INTEGER;
ALTER TABLE accounts ADD COLUMN restorable_until INTEGER;

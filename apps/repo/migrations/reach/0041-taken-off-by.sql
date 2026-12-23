-- Who keeps an agent off a repository (githost#898). 0: an administrator, or it was written before this was kept,
-- and only an administrator gives it a role again. 1: its own person, or an agent above it, took it off,
-- where no administrator had set its role, so its person may bring it back.
ALTER TABLE shut_out ADD COLUMN by_own INTEGER NOT NULL DEFAULT 0;

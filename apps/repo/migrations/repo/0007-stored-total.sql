-- The repo aspect, version 7 (githost/githost#649): one total of what the repository keeps that counts
-- toward its payer's storage, in place of the count of what its pushes stored. Whoever pays is told
-- this total whole, never a change, so a repeat counts nothing twice and a new owner is told all of it.
--   stored_bytes: its own packs (not a fork's borrowed ones), release files, CI artifacts and caches,
--     the images its payer pays for, and the versions of text it keeps. Written beside each of them.
--   stored_at: when it last changed, in ms, and past the change before: an older one told late is ignored.
-- What it is now is filled in by stored/2, once every table it sums is at its latest.
ALTER TABLE repo ADD COLUMN stored_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE repo ADD COLUMN stored_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE repo DROP COLUMN pushed_bytes;
-- A transfer tells the new payer the total as it is then.
ALTER TABLE repo_transfer DROP COLUMN bytes;

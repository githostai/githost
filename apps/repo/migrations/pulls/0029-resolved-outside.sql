-- A thread copied from GitHub that somebody had resolved there (githost#1025): who did, as an author from there is kept
-- (issues/outside.ts). GitHub doesn't say when, so `resolved_at` stays NULL. NULL: not known to be, or reopened here.
ALTER TABLE review_threads ADD COLUMN resolved_outside TEXT;

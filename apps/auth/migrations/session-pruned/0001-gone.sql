-- The newest session let go: no session is any more, however many an agent has had (githost#765), and
-- nothing has read this since the release before.
ALTER TABLE SessionState DROP COLUMN prunedBefore;

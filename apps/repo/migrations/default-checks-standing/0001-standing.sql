-- The checks that failed on the default branch and haven't had another say since (githost#1147): JSON, a list of
-- at most MAX_STANDING, in one row, so a change to any of them writes one. A smaller check that passes on a newer
-- commit says nothing of these. `sent`: default_checks.sent as this was last kept beside it. Where the two differ, a
-- release that doesn't know this table has kept that row since, and the list is worked out again, as it is where
-- there's no row yet: so it's empty here, and filled at the branch's next check or push.
CREATE TABLE default_checks_standing (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  standing TEXT NOT NULL,
  sent TEXT
) STRICT;

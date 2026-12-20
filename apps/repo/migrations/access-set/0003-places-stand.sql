-- The team places that stand as this runs (reach 0027's added_at, which gave them 0) stamped after every
-- mark made so far, as AccessSetSql.timeAfterMarks would. Before reach 0027, a person's leaving deleted
-- their places in the act, so every place here now was given after any leaving mark still live: one
-- given back to someone who left and was added again while their mark's cascade ran. At 0, that mark
-- would refuse it (ReachSql.placeKept) and its cascade delete it. Here, after reach's migrations, since
-- mark_clock is access-set 0002's; on a new object there are no places and it changes nothing.
UPDATE team_members SET added_at = MAX(
  COALESCE((SELECT last FROM mark_clock WHERE id = 0), 0),
  COALESCE((SELECT MAX(at) FROM withdrawals), 0)
) + 1;

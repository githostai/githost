-- A feed payload holds no issue's or pull request's title, as the repository's log no longer does
-- (event-titles/0001): the title an event shows is its row's, which goes when the issue does. One in a
-- payload would outlive it, and an unblocked or named issue's row holds the other issue's (githost#551).
-- Nothing reads these. A milestone's title and a failed build's line aren't an issue's, and stay.
-- Only the rows that hold one are written: one written since the log stopped keeping titles costs a read.
UPDATE feed_events SET payload = CASE
  WHEN kind IN ('issues.renamed', 'pulls.renamed') THEN json_remove(payload, '$.from', '$.to')
  WHEN kind IN ('issues.edited', 'pulls.edited') THEN json_remove(payload, '$.changes.title.from')
  WHEN kind = 'issues.cross_referenced' THEN json_remove(payload, '$.sourceTitle')
  ELSE json_remove(payload, '$.title')
END
WHERE kind IN (
  'issues.renamed', 'pulls.renamed', 'issues.edited', 'pulls.edited', 'issues.cross_referenced',
  'issues.opened', 'pulls.opened', 'issues.unblocked', 'budget.spent', 'runs.requested', 'runs.approved'
) AND json_type(
  payload,
  CASE
    WHEN kind IN ('issues.renamed', 'pulls.renamed') THEN '$.from'
    WHEN kind IN ('issues.edited', 'pulls.edited') THEN '$.changes.title.from'
    WHEN kind = 'issues.cross_referenced' THEN '$.sourceTitle'
    ELSE '$.title'
  END
) IS NOT NULL;

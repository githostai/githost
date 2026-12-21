-- A feed payload holds no issue's or pull request's title, as the repository's log no longer does
-- (event-titles/0001): the title an event shows is its row's, which goes when the issue does. One in a
-- payload would outlive it, and an unblocked or named issue's row holds the other issue's (githost#551).
-- Nothing reads these. A milestone's title and a failed build's line aren't an issue's, and stay.
UPDATE feed_events SET payload =
  json_remove(payload, '$.from', '$.to', '$.changes.title.from', '$.sourceTitle', '$.title')
WHERE kind IN (
  'issues.renamed', 'pulls.renamed', 'issues.edited', 'pulls.edited', 'issues.cross_referenced',
  'issues.opened', 'pulls.opened', 'issues.unblocked', 'budget.spent', 'runs.requested', 'runs.approved'
);

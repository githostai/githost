-- An agent's activity holds copies of feed payloads, so the same titles leave them (feed/0010).
UPDATE actor_feed SET payload =
  json_remove(payload, '$.from', '$.to', '$.changes.title.from', '$.sourceTitle', '$.title')
WHERE kind IN (
  'issues.renamed', 'pulls.renamed', 'issues.edited', 'pulls.edited', 'issues.cross_referenced',
  'issues.opened', 'pulls.opened', 'issues.unblocked', 'budget.spent', 'runs.requested', 'runs.approved'
);

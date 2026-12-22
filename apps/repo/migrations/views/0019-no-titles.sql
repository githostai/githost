-- An agent's activity holds copies of feed payloads, so the same titles leave them (feed/0010).
-- Only the rows that hold one are written: one written since the log stopped keeping titles costs a read.
UPDATE actor_feed SET payload = CASE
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

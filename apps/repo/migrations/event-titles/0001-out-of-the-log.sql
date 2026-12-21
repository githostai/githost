-- The event-titles aspect: the log keeps no issue's or pull request's title (src/events/words.ts), so
-- what a payload holds in its place is now where to read it, and the rows written before say so too. A
-- title left in one would outlive its issue, and be archived with it. An aspect of its own, after
-- issues: it reads issue_events, which is where a rename's and a mention's titles are kept.
--
-- One pass over the log, which holds 90 days, and only the rows with a title are written. A rename's
-- timeline row has its number, its time and the same old title; where there's none, `timeline` is null
-- and whoever asks is told there's no title to say.
UPDATE repo_events SET payload = CASE
  WHEN type IN ('issues.renamed', 'pulls.renamed') THEN
    json_set(
      json_remove(payload, '$.from', '$.to'),
      '$.timeline',
      (SELECT e.event_id FROM issue_events e
        WHERE e.number = CAST(repo_events.subject_id AS INTEGER) AND e.at = repo_events.at
          AND e.event = 'renamed'
          AND json_extract(e.data, '$.from') = json_extract(repo_events.payload, '$.from')
        LIMIT 1)
    )
  WHEN type IN ('issues.edited', 'pulls.edited') THEN
    json_set(
      payload,
      '$.changes.title',
      json_object(
        'timeline',
        (SELECT e.event_id FROM issue_events e
          WHERE e.number = CAST(repo_events.subject_id AS INTEGER) AND e.at = repo_events.at
            AND e.event = 'renamed'
            AND json_extract(e.data, '$.from') = json_extract(repo_events.payload, '$.changes.title.from')
          LIMIT 1)
      )
    )
  WHEN type = 'issues.cross_referenced' THEN
    json_set(
      json_remove(payload, '$.sourceTitle'),
      '$.timeline',
      (SELECT e.event_id FROM issue_events e
        WHERE e.event = 'cross-referenced' AND e.number = CAST(repo_events.subject_id AS INTEGER)
          AND json_extract(e.data, '$.sourceRepoId') = json_extract(repo_events.payload, '$.sourceRepoId')
          AND json_extract(e.data, '$.sourceNumber') = json_extract(repo_events.payload, '$.sourceNumber')
        LIMIT 1)
    )
  ELSE json_remove(payload, '$.title')
END
-- By type first, so only these rows' payloads are parsed. Any other event's title isn't an issue's: a
-- milestone's, or a failed build's line.
WHERE type IN (
  'issues.renamed', 'pulls.renamed', 'issues.edited', 'pulls.edited', 'issues.cross_referenced',
  'issues.opened', 'pulls.opened', 'issues.unblocked', 'budget.spent', 'runs.requested', 'runs.approved'
) AND json_type(
  payload,
  CASE
    WHEN type IN ('issues.renamed', 'pulls.renamed') THEN '$.from'
    WHEN type IN ('issues.edited', 'pulls.edited') THEN '$.changes.title.from'
    WHEN type = 'issues.cross_referenced' THEN '$.sourceTitle'
    ELSE '$.title'
  END
) IS NOT NULL;

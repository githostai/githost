-- Who last changed the words of a description or a comment, and when (githost#1101); null while they're as first
-- written. Ticking a box isn't that (issues-ops.ts, editedBy). A null edited_by beside an edited_at: nobody knows who.
ALTER TABLE issues ADD COLUMN edited_at INTEGER;

ALTER TABLE issues ADD COLUMN edited_by INTEGER;

ALTER TABLE issue_comments ADD COLUMN edited_at INTEGER;

ALTER TABLE issue_comments ADD COLUMN edited_by INTEGER;

-- What was edited before this, by the earlier wordings still kept: each says who replaced it, and the next one, or the
-- words as they stand, is what they left. One that left the same words but for ticks or how its lines end isn't an edit.
-- Where a wording was ever taken out of the history, nobody is named: whoever stands last there may not be who was last.
UPDATE issues SET edited_at = w.at, edited_by = w.actor
FROM (
  SELECT number, at, actor, MAX(version) FROM (
    SELECT i.number, v.version, v.at, v.actor, json_extract(v.prior, '$') AS was,
      CASE LEAD(v.version) OVER later
        WHEN v.version + 1 THEN LEAD(json_extract(v.prior, '$')) OVER later
        ELSE CASE WHEN LEAD(v.version) OVER later IS NULL THEN i.body END
      END AS became
    FROM issues i JOIN issues_versions v ON v.thing_id = 'issue/' || i.number || '/body'
    WHERE v.thing_id NOT IN (
      SELECT COALESCE(json_extract(payload, '$.thing'), '') FROM repo_events WHERE type = 'issues.revision_deleted'
    )
    WINDOW later AS (PARTITION BY v.thing_id ORDER BY v.version)
  )
  WHERE replace(replace(rtrim(replace(was, char(13), ''), char(10) || ' '), '[x]', '[ ]'), '[X]', '[ ]')
    <> replace(replace(rtrim(replace(became, char(13), ''), char(10) || ' '), '[x]', '[ ]'), '[X]', '[ ]')
  GROUP BY number
) w
WHERE issues.number = w.number;

UPDATE issue_comments SET edited_at = w.at, edited_by = w.actor
FROM (
  SELECT comment_id, at, actor, MAX(version) FROM (
    SELECT c.comment_id, v.version, v.at, v.actor, json_extract(v.prior, '$') AS was,
      CASE LEAD(v.version) OVER later
        WHEN v.version + 1 THEN LEAD(json_extract(v.prior, '$')) OVER later
        ELSE CASE WHEN LEAD(v.version) OVER later IS NULL THEN c.body END
      END AS became
    FROM issue_comments c JOIN issues_versions v ON v.thing_id = 'comment/' || c.comment_id
    WHERE v.thing_id NOT IN (
      SELECT COALESCE(json_extract(payload, '$.thing'), '') FROM repo_events WHERE type = 'issues.revision_deleted'
    )
    WINDOW later AS (PARTITION BY v.thing_id ORDER BY v.version)
  )
  WHERE replace(replace(rtrim(replace(was, char(13), ''), char(10) || ' '), '[x]', '[ ]'), '[X]', '[ ]')
    <> replace(replace(rtrim(replace(became, char(13), ''), char(10) || ' '), '[x]', '[ ]'), '[X]', '[ ]')
  GROUP BY comment_id
) w
WHERE issue_comments.comment_id = w.comment_id;

-- A comment changed by nobody knows whom: edited on GitHub before it was copied here, or with a wording taken out.
UPDATE issue_comments SET edited_at = updated_at
WHERE updated_at > created_at
  AND edited_at IS NULL
  AND (
    NOT EXISTS (SELECT 1 FROM issues_versions v WHERE v.thing_id = 'comment/' || comment_id)
    OR 'comment/' || comment_id IN (
      SELECT json_extract(payload, '$.thing') FROM repo_events WHERE type = 'issues.revision_deleted'
    )
  );

-- Who last changed the words of a description or a comment, and when (githost#1101); null while they're as first
-- written. Ticking a box isn't that (issues-ops.ts, editedBy). A null edited_by beside an edited_at: nobody knows who.
ALTER TABLE issues ADD COLUMN edited_at INTEGER;

ALTER TABLE issues ADD COLUMN edited_by INTEGER;

ALTER TABLE issue_comments ADD COLUMN edited_at INTEGER;

ALTER TABLE issue_comments ADD COLUMN edited_by INTEGER;

-- What was edited before this, by the earlier wordings still kept: each says who replaced it, and the next one, or the
-- words as they stand, is what they left. Read back from the newest to the first that isn't only ticks or how its lines
-- end. Where a wording was ever taken out of the history, nobody is named: a later one takes its number, so whoever
-- stands last there may not be who was last.
UPDATE issues SET (edited_at, edited_by) = (
  SELECT v.at, v.actor
  FROM issues_versions v
    LEFT JOIN issues_versions n ON n.thing_id = v.thing_id AND n.version = v.version + 1
  WHERE v.thing_id = 'issue/' || issues.number || '/body'
    AND replace(replace(rtrim(replace(json_extract(v.prior, '$'), char(13), ''), char(10) || ' '), '[x]', '[ ]'), '[X]', '[ ]')
      <> replace(replace(rtrim(replace(COALESCE(json_extract(n.prior, '$'), issues.body), char(13), ''), char(10) || ' '), '[x]', '[ ]'), '[X]', '[ ]')
  ORDER BY v.version DESC LIMIT 1
)
WHERE EXISTS (SELECT 1 FROM issues_versions v WHERE v.thing_id = 'issue/' || issues.number || '/body')
  AND 'issue/' || issues.number || '/body' NOT IN (
    SELECT COALESCE(json_extract(payload, '$.thing'), '') FROM repo_events WHERE type = 'issues.revision_deleted'
  );

UPDATE issue_comments SET (edited_at, edited_by) = (
  SELECT v.at, v.actor
  FROM issues_versions v
    LEFT JOIN issues_versions n ON n.thing_id = v.thing_id AND n.version = v.version + 1
  WHERE v.thing_id = 'comment/' || issue_comments.comment_id
    AND replace(replace(rtrim(replace(json_extract(v.prior, '$'), char(13), ''), char(10) || ' '), '[x]', '[ ]'), '[X]', '[ ]')
      <> replace(replace(rtrim(replace(COALESCE(json_extract(n.prior, '$'), issue_comments.body), char(13), ''), char(10) || ' '), '[x]', '[ ]'), '[X]', '[ ]')
  ORDER BY v.version DESC LIMIT 1
)
WHERE EXISTS (SELECT 1 FROM issues_versions v WHERE v.thing_id = 'comment/' || issue_comments.comment_id)
  AND 'comment/' || issue_comments.comment_id NOT IN (
    SELECT COALESCE(json_extract(payload, '$.thing'), '') FROM repo_events WHERE type = 'issues.revision_deleted'
  );

-- A comment changed by nobody knows whom: edited on GitHub before it was copied here, or with a wording taken out.
UPDATE issue_comments SET edited_at = updated_at
WHERE updated_at > created_at
  AND edited_at IS NULL
  AND (
    NOT EXISTS (SELECT 1 FROM issues_versions v WHERE v.thing_id = 'comment/' || issue_comments.comment_id)
    OR 'comment/' || issue_comments.comment_id IN (
      SELECT COALESCE(json_extract(payload, '$.thing'), '') FROM repo_events WHERE type = 'issues.revision_deleted'
    )
  );

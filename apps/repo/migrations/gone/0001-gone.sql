-- The Inbox's gone aspect (src/inbox/gone/, githost#551): the issues this Inbox was told are deleted, or
-- back. A row stays after the issue is back, or gone for good, so what arrives late is known for old.
CREATE TABLE gone_issues (
  repo_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('deleted', 'purged', 'restored')),
  -- When it became so, by its repository's clock.
  at INTEGER NOT NULL,
  PRIMARY KEY (repo_id, number)
) STRICT, WITHOUT ROWID;
CREATE INDEX gone_issues_at ON gone_issues (at);
-- What this Inbox held of an issue while it's deleted: each row as it was, whole, to put back. Gone when
-- the issue is back or gone for good.
CREATE TABLE gone_rows (
  repo_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  -- The table it's from, and its key there.
  source TEXT NOT NULL,
  id TEXT NOT NULL,
  -- Its columns by name, as JSON.
  row TEXT NOT NULL,
  PRIMARY KEY (repo_id, number, source, id)
) STRICT, WITHOUT ROWID;

-- A line that nothing blocks an issue now names the one that did by number alone, so a deleted issue's
-- title isn't left on the issues it blocked. Those stored before lose theirs. A held value is JSON in a
-- string, and json_set would put a JSON function's result in as an object: `|| ''` keeps it text.
UPDATE slots SET
  now_facets = CASE WHEN json_extract(now_facets, '$.unblocked[0]') LIKE '{%'
    THEN json_set(now_facets, '$.unblocked[0]', json_remove(json_extract(now_facets, '$.unblocked[0]'), '$.title') || '')
    ELSE now_facets END,
  seen_facets = CASE WHEN json_extract(seen_facets, '$.unblocked[0]') LIKE '{%'
    THEN json_set(seen_facets, '$.unblocked[0]', json_remove(json_extract(seen_facets, '$.unblocked[0]'), '$.title') || '')
    ELSE seen_facets END,
  said_facets = CASE WHEN json_extract(said_facets, '$.unblocked[0]') LIKE '{%'
    THEN json_set(said_facets, '$.unblocked[0]', json_remove(json_extract(said_facets, '$.unblocked[0]'), '$.title') || '')
    ELSE said_facets END
WHERE now_facets LIKE '%"unblocked"%';
UPDATE slots SET change = json_set(
  change,
  '$.items', (
    SELECT json_group_array(json(
      CASE WHEN json_extract(i.value, '$.kind') = 'unblocked' THEN json_remove(i.value, '$.title') ELSE i.value END
    )) FROM json_each(slots.change, '$.items') i
  ),
  '$.text', replace(
    json_extract(change, '$.text'),
    coalesce((
      SELECT ' "' || json_extract(i.value, '$.title') || '"' FROM json_each(slots.change, '$.items') i
      WHERE json_extract(i.value, '$.kind') = 'unblocked' LIMIT 1
    ), ''),
    ''
  )
)
WHERE change LIKE '%"unblocked"%';
UPDATE session_acks SET before = json_set(
  before, '$.seen', json_set(
    json_extract(before, '$.seen'), '$.unblocked[0]',
    json_remove(json_extract(json_extract(before, '$.seen'), '$.unblocked[0]'), '$.title') || ''
  ) || ''
)
WHERE json_extract(json_extract(before, '$.seen'), '$.unblocked[0]') LIKE '{%';
UPDATE session_acks SET earlier = (
  SELECT json_group_array(json(
    CASE WHEN json_extract(json_extract(e.value, '$.before.seen'), '$.unblocked[0]') LIKE '{%'
      THEN json_set(e.value, '$.before.seen', json_set(
        json_extract(e.value, '$.before.seen'), '$.unblocked[0]',
        json_remove(json_extract(json_extract(e.value, '$.before.seen'), '$.unblocked[0]'), '$.title') || ''
      ) || '')
      ELSE e.value END
  )) FROM json_each(session_acks.earlier) e
)
WHERE earlier LIKE '%unblocked%';

-- What's ready for the Inbox's owner on each slot (slots/asks.ts), as GET /ready reads it: `ask` is the
-- kind while it stands and null once it's answered, read or put away, so the partial index holds only
-- live ones (a held line, which its person can't read yet, is left out as it's read: naming `held` here
-- would make every write that sets it write this index too). ask_at orders them, the longest waiting
-- first: when the kind last changed. A write names these columns only when the kind changes, so a
-- comment on a pull request that waits on its reviewer writes nothing more.
-- ask_done is the newest version Done put away; only something asked since is ready again.
ALTER TABLE slots ADD COLUMN ask TEXT;
ALTER TABLE slots ADD COLUMN ask_at INTEGER;
ALTER TABLE slots ADD COLUMN ask_done INTEGER NOT NULL DEFAULT 0;

-- Rows written before this hold no ask, so GET /ready (and Home and an agent's wake, which read it) would
-- start empty. They're filled here by askOf's rule (slots/asks.ts), read off the same facets, with one
-- difference: before this a reviewer's own review left no mark on their request, so a request stands
-- only when nobody has reviewed since it was made. It can leave one out; it never offers one that's
-- answered. ask_at is the slot's `at`, the newest event it holds: the closest these rows know to when
-- it asked. Nothing has been put away yet, so ask_done stays 0.
UPDATE slots SET ask = CASE
  -- Asked until answered, while the issue or pull request is open.
  WHEN coalesce(json_extract(now_facets, '$.state[0]'), 'open') NOT IN ('closed', 'merged') AND (
    json_extract(now_facets, '$.review[0]') = '1'
    AND json_extract(now_facets, '$.review[1]') > max(
      ifnull(json_extract(now_facets, '$.approved[1]'), 0),
      ifnull(json_extract(now_facets, '$.changes[1]'), 0),
      ifnull(json_extract(now_facets, '$.reviewed[1]'), 0)
    )
  ) THEN 'review'
  WHEN coalesce(json_extract(now_facets, '$.state[0]'), 'open') NOT IN ('closed', 'merged')
    AND EXISTS (SELECT 1 FROM json_each(now_facets) f
      WHERE f.key LIKE 'approval:%' AND json_extract(f.value, '$[0]') != '') THEN 'approval'
  WHEN coalesce(json_extract(now_facets, '$.state[0]'), 'open') NOT IN ('closed', 'merged')
    AND json_extract(subject, '$.type') = 'KeyAsk' THEN
    CASE
      WHEN json_extract(now_facets, '$.ask[0]') IS NOT NULL THEN
        CASE WHEN json_extract(now_facets, '$.ask[0]') = '1' THEN 'key' END
      WHEN json_extract(now_facets, '$.event[0]') IS NOT json_extract(seen_facets, '$.event[0]') THEN 'key'
    END
  WHEN coalesce(json_extract(now_facets, '$.state[0]'), 'open') NOT IN ('closed', 'merged')
    AND json_extract(now_facets, '$.assigned[0]') = '1' THEN 'assigned'
  WHEN coalesce(json_extract(now_facets, '$.state[0]'), 'open') NOT IN ('closed', 'merged')
    AND json_extract(now_facets, '$.mention[0]') IS NOT NULL
    AND json_extract(now_facets, '$.mention[0]') IS NOT json_extract(seen_facets, '$.mention[0]') THEN 'mention'
  -- Ready until read: a reason that wakes, with something unread, while it's open.
  WHEN reason IN ('goal', 'key_ask', 'invitation', 'budget', 'account', 'watch_done', 'delegated',
      'goal_closed', 'next', 'ci_activity')
    AND coalesce(json_extract(now_facets, '$.state[0]'), 'open') NOT IN ('closed', 'merged')
    AND EXISTS (SELECT 1 FROM json_each(now_facets) f
      WHERE json_extract(f.value, '$[0]') IS NOT json_extract(seen_facets, '$."' || f.key || '"[0]'))
  THEN CASE
    WHEN reason = 'ci_activity' THEN 'build'
    WHEN json_extract(subject, '$.type') IN ('RepositoryInvitation', 'OrganizationInvitation') THEN 'invitation'
    WHEN reason = 'key_ask' THEN NULL
    ELSE 'ask'
  END
END;
UPDATE slots SET ask_at = at WHERE ask IS NOT NULL;

CREATE INDEX slots_ask ON slots (ask, repo_id, ask_at) WHERE ask IS NOT NULL;

-- What's ready on the rows slots/0010 found, which it added `ask` to and left null. It runs once on every
-- Inbox: one that hasn't woken since 0010, whose rows are all from before it; one filled once from
-- outside, by the statement this replaces; and one that ran 0010 in between, holding both.
--
-- It fills only rows with no ask that nobody put away (ask_done = 0). Since 0010, a null ask on such a
-- row can also be the code's answer (askOf, slots/asks.ts): answered, read, closed, or waiting on its
-- author. So the rule here must stay at least as strict as askOf, branch for branch, and it is: the
-- same facets in the same order, nothing askOf leaves out, its wake reasons a subset of `wakes`, and
-- less where old rows know less (before 0010 a reviewer's own review left no mark on their request,
-- so a request stands only when nobody has reviewed since it was made). A row the code left empty is
-- computed empty again, and a row that holds an ask keeps it and its ask_at. A change to askOf that
-- holds back more than it did is a change to make here too, while any Inbox may still run this.
--
-- ask_at is set on the rows it fills, to the slot's `at`, the newest event it holds: the closest an
-- old row knows to when it asked.
UPDATE slots SET ask = f.ask, ask_at = slots.at
FROM (
  SELECT key, CASE
      -- A computer's question about its transcripts stands until it's answered, and is nothing else.
      WHEN json_extract(subject, '$.type') = 'TranscriptAsk' THEN
        CASE WHEN json_extract(now_facets, '$.ask[0]') = '1' THEN 'transcripts' END
      -- Asked until answered, while the issue or pull request is open.
      WHEN coalesce(json_extract(now_facets, '$.state[0]'), 'open') NOT IN ('closed', 'merged') AND (
        json_extract(now_facets, '$.review[0]') = '1'
        AND json_extract(now_facets, '$.review[1]') > max(
          ifnull(json_extract(now_facets, '$.approved[1]'), 0),
          ifnull(json_extract(now_facets, '$.changes[1]'), 0),
          ifnull(json_extract(now_facets, '$.reviewed[1]'), 0)
        )
      )
        -- Not while the pull request waits on its author (asks.ts onAuthor).
        AND NOT (ifnull(json_extract(now_facets, '$.turn[0]'), '') = '0'
          AND ifnull(json_extract(now_facets, '$.turn[1]'), -1) >= ifnull(json_extract(now_facets, '$.review[1]'), 0))
      THEN 'review'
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
    END AS ask
  FROM slots
  WHERE ask IS NULL AND ask_done = 0
) AS f
WHERE slots.key = f.key AND f.ask IS NOT NULL;

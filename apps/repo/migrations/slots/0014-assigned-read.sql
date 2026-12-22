-- An assignment is ready until it's read, no longer until it's removed (asks.ts askOf, githost#793): it can stay
-- open for months, and assigned issues have a page of their own. The rows that hold one already read say what
-- askOf says of them now: a mention, where one is unread and newer than what Done put away, or nothing. Read
-- through slots_ask, so only the assignments that stand, and nothing on a new Inbox.
--
-- One it leaves for the next write there to say, being rare: something else unread under a reason that wakes by
-- itself (a goal handed over) is `ask` to askOf, and nothing here until then. Its thread is still unread.
UPDATE slots SET
  ask = f.ask,
  ask_at = CASE WHEN f.ask IS NULL THEN NULL ELSE ask_at END
FROM (
  SELECT key, CASE
      WHEN json_extract(now_facets, '$.mention[0]') IS NOT json_extract(seen_facets, '$.mention[0]')
        AND json_extract(now_facets, '$.mention[1]') > ask_done
      THEN 'mention'
    END AS ask
  FROM slots INDEXED BY slots_ask
  WHERE ask = 'assigned'
    AND json_extract(now_facets, '$.assigned[0]') IS json_extract(seen_facets, '$.assigned[0]')
) AS f
WHERE slots.key = f.key;

-- An assignment is ready until it's read, no longer until it's removed (asks.ts askOf, githost#793): it can stay
-- open for months, and assigned issues have a page of their own. The rows that hold one already read keep it
-- no longer. Read through slots_ask, so only the assignments that stand, and nothing on a new Inbox.
UPDATE slots SET
  ask = CASE WHEN json_extract(now_facets, '$.mention[0]') IS NOT json_extract(seen_facets, '$.mention[0]') THEN 'mention' END,
  ask_at = CASE WHEN json_extract(now_facets, '$.mention[0]') IS NOT json_extract(seen_facets, '$.mention[0]') THEN ask_at END
WHERE ask = 'assigned'
  AND json_extract(now_facets, '$.assigned[0]') IS json_extract(seen_facets, '$.assigned[0]');

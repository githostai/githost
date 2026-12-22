-- The fact that says whether an agent may act is account/standing (githost#734), and one still to be
-- delivered is said that way: a grant that allowed nothing was how an end was told, and an agent's first
-- one gave it its roles: the role that permits no more than it did, and none where it had no grant.
ALTER TABLE StreamCursor RENAME COLUMN grantSeq TO standingSeq;

UPDATE StreamEvent SET event = (
  SELECT json_remove(
    json_set(event,
      '$.type', 'account/standing',
      '$.state', CASE WHEN gone THEN 'ended' ELSE 'live' END,
      '$.given', json(CASE
        WHEN gone OR json_extract(event, '$.version') <> 0
          OR json_type(event, '$.grant') IS NOT 'object' THEN 'null'
        ELSE json_object(
          'role', CASE
            WHEN json_extract(event, '$.grant.scopes.administration') = 'write' THEN 'admin'
            WHEN json_extract(event, '$.grant.scopes.contents') = 'write' THEN 'write'
            WHEN json_extract(event, '$.grant.scopes.issues') = 'write'
              AND json_extract(event, '$.grant.scopes.pull_requests') = 'write' THEN 'triage'
            ELSE 'read' END,
          'repos', json(COALESCE(event -> '$.grant.repos', '[]')))
        END)),
    '$.grant')
  FROM (SELECT COALESCE(
    json_extract(event, '$.grant.scopes') = '{}' AND json_extract(event, '$.grant.repos') = '[]', 0) AS gone))
  WHERE json_extract(event, '$.type') = 'account/grant';

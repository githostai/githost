-- The refs aspect, version 22: a save of an agent's unpushed work (a refs/heads/ended/ branch, refs.ts isEnded) isn't
-- a push. Neither making one nor deleting one changes the count of refs, or whose push was the latest and to what.
DROP TRIGGER ref_facts_ai;

DROP TRIGGER ref_facts_ad;

DROP TRIGGER ref_facts_push;

CREATE TRIGGER ref_facts_ai AFTER INSERT ON refs
  WHEN substr(new.name, 1, 13) <> 'refs/reviews/' AND substr(new.name, 1, 17) <> 'refs/heads/ended/' BEGIN
  UPDATE ref_facts SET refs = refs + 1 WHERE one = 1;
END;

CREATE TRIGGER ref_facts_ad AFTER DELETE ON refs
  WHEN substr(old.name, 1, 13) <> 'refs/reviews/' AND substr(old.name, 1, 17) <> 'refs/heads/ended/' BEGIN
  UPDATE ref_facts SET refs = refs - 1 WHERE one = 1;
END;

CREATE TRIGGER ref_facts_push AFTER INSERT ON ref_log
  WHEN new.reason = 'push'
    AND (substr(new.ref, 1, 11) = 'refs/heads/' OR substr(new.ref, 1, 10) = 'refs/tags/')
    AND substr(new.ref, 1, 29) <> 'refs/heads/gh-readonly-queue/'
    AND substr(new.ref, 1, 17) <> 'refs/heads/ended/' BEGIN
  UPDATE ref_facts SET last_push_ref = new.ref, last_push_agent = new.agent_id WHERE one = 1;
END;

-- The saves there are now come off the count: a range of the refs' own key ('0' follows '/').
UPDATE ref_facts SET refs = refs - (
  SELECT count(*) FROM refs WHERE name >= 'refs/heads/ended/' AND name < 'refs/heads/ended0'
);

-- Where a save stands as the latest push, the push before it does again, if it's among the log's newest 1,000 updates
-- (never a read that grows with history). Otherwise nobody is named, and the time stays until the next push.
UPDATE repo SET pushed_at = COALESCE((
  SELECT at FROM (SELECT seq, ref, reason, at FROM ref_log ORDER BY seq DESC LIMIT 1000)
  WHERE reason = 'push'
    AND (substr(ref, 1, 11) = 'refs/heads/' OR substr(ref, 1, 10) = 'refs/tags/')
    AND substr(ref, 1, 29) <> 'refs/heads/gh-readonly-queue/'
    AND substr(ref, 1, 17) <> 'refs/heads/ended/'
  ORDER BY seq DESC LIMIT 1
), pushed_at)
WHERE (SELECT substr(last_push_ref, 1, 17) FROM ref_facts WHERE one = 1) = 'refs/heads/ended/';

UPDATE ref_facts SET (last_push_ref, last_push_agent) = (
  SELECT ref, agent_id FROM (SELECT seq, ref, reason, agent_id FROM ref_log ORDER BY seq DESC LIMIT 1000)
  WHERE reason = 'push'
    AND (substr(ref, 1, 11) = 'refs/heads/' OR substr(ref, 1, 10) = 'refs/tags/')
    AND substr(ref, 1, 29) <> 'refs/heads/gh-readonly-queue/'
    AND substr(ref, 1, 17) <> 'refs/heads/ended/'
  ORDER BY seq DESC LIMIT 1
)
WHERE substr(last_push_ref, 1, 17) = 'refs/heads/ended/';

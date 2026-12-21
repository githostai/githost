-- The stored aspect, version 2 (githost/githost#649): its total is the repository's own row's now
-- (repo/7), so its table goes. The total is summed here once from what the repository keeps, the same
-- sum as StoredSql.recount: what each change had told the payer was wrong wherever two repositories of
-- one owner gave their changes the same id, or a repository had changed owner.
UPDATE repo SET
  stored_at = CAST(unixepoch('subsec') * 1000 AS INTEGER),
  stored_bytes =
    COALESCE((SELECT SUM(bytes) FROM packs WHERE key LIKE 'r' || repo.repo_id || '/%'), 0)
    + COALESCE((SELECT SUM(bytes) FROM release_assets), 0)
    + COALESCE((SELECT SUM(bytes) FROM ci_artifacts WHERE state = 'ready'), 0)
    + COALESCE((SELECT SUM(size) FROM ci_caches WHERE status = 'ready'), 0)
    + COALESCE((SELECT SUM(bytes) FROM images WHERE payer_id IS NULL AND gone_at IS NULL), 0)
    + COALESCE((SELECT SUM(bytes) FROM issues_versions), 0)
    + COALESCE((SELECT SUM(bytes) FROM pulls_versions), 0)
    + COALESCE((SELECT SUM(bytes) FROM merge_versions), 0)
    + COALESCE((SELECT SUM(bytes) FROM watches_versions), 0);
DROP TABLE stored;

-- What a release's or CI's settle still queued goes on as packs/settle: it releases what was held, and
-- tells the total.
UPDATE actor_queue
SET type = 'packs/settle', payload = REPLACE(payload, '"releases/settle"', '"packs/settle"')
WHERE type = 'releases/settle';
UPDATE actor_queue
SET payload = REPLACE(payload, '"releases/settle"', '"packs/settle"')
WHERE type = 'queue/group' AND instr(payload, '"releases/settle"') > 0;

-- The payer hears the total (priority 1, background). None on a new object, which has no row yet.
INSERT INTO actor_queue (type, payload, messageId, priority, scheduled)
  SELECT 'stored/settle', '{"type":"stored/settle"}', 0, 1, 0 FROM repo WHERE true
  ON CONFLICT (type, payload) DO UPDATE SET scheduled = 0;

-- The images aspect, version 4 (githost/githost#488): an image counts against its repository's storage,
-- but an outsider's in a public repository against whoever pays for them (themselves, or for an agent
-- whoever owns it).
--
-- `payer_id` is that outsider's payer. NULL: it counts with the repository's own bytes, for the
-- repository's payer. So does one a restore brought: its export says who uploaded it, and nobody is
-- charged on a file's word.
ALTER TABLE images ADD COLUMN payer_id INTEGER;
UPDATE images SET payer_id = COALESCE(uploader_owner_id, uploader_id)
  WHERE charged = 'allowance' AND (SELECT visibility FROM repo) = 'public';
-- An outsider's in a private or internal repository was counted to nobody: now it's the owner's.
INSERT INTO actor_queue (type, payload, messageId, priority, scheduled)
  SELECT 'packs/settle', json_object('type', 'packs/settle', 'id', 'images-4:' || repo_id, 'bytes', SUM(bytes), 'failures', 0), 0, 1, 0
  FROM images WHERE charged = 'allowance' AND payer_id IS NULL AND gone_at IS NULL GROUP BY repo_id;
ALTER TABLE images DROP COLUMN charged;
DROP TABLE images_allowance;

-- Each payer's image bytes here: what its Tenant is told, and whom a purge tells they're gone.
CREATE TABLE images_payers (
  payer_id INTEGER PRIMARY KEY,
  bytes INTEGER NOT NULL CHECK (bytes >= 0)
);
INSERT INTO images_payers (payer_id, bytes)
  SELECT payer_id, SUM(bytes) FROM images WHERE payer_id IS NOT NULL AND gone_at IS NULL GROUP BY payer_id;

-- Those payers' Tenants have never heard of them: images/count tells each (priority 1, background).
INSERT INTO actor_queue (type, payload, messageId, priority, scheduled)
  SELECT 'images/count', json_object('type', 'images/count', 'payerId', payer_id, 'failures', 0), 0, 1, 0
  FROM images_payers;

-- A settle still queued for the owner goes on as packs/settle, which has the same fields and does the same.
UPDATE actor_queue
SET type = 'packs/settle', payload = REPLACE(payload, '"images/settle"', '"packs/settle"')
WHERE type = 'images/settle';
UPDATE actor_queue
SET payload = REPLACE(payload, '"images/settle"', '"packs/settle"')
WHERE type = 'queue/group' AND instr(payload, '"images/settle"') > 0;

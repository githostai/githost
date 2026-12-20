-- The webhooks aspect, version 4: how many deliveries each hook's log holds, so recording one trims
-- what's past KEEP_DELIVERIES by reading only its oldest, not the whole log.
ALTER TABLE webhooks ADD COLUMN logged INTEGER NOT NULL DEFAULT 0;
UPDATE webhooks SET logged = (
  SELECT count(*) FROM webhook_deliveries d WHERE d.webhook_id = webhooks.webhook_id
);

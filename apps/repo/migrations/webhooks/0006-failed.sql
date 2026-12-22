-- The webhooks aspect, version 6 (githost#768): somebody opens a hook's log because something failed, and
-- a busy day of good deliveries could push the failure out first. So a log keeps its newest
-- KEEP_DELIVERIES failed ones apart from its newest KEEP_DELIVERIES good ones, and lists either alone.
-- `failed` is anything but a 2xx, no answer (0) included.
ALTER TABLE webhook_deliveries ADD COLUMN failed INTEGER
  GENERATED ALWAYS AS (status_code NOT BETWEEN 200 AND 299) VIRTUAL;
-- One index in place of one, so a delivery writes no more rows than before.
CREATE INDEX webhook_deliveries_kind ON webhook_deliveries (webhook_id, failed, delivery_id);
DROP INDEX webhook_deliveries_hook;
-- Of `logged`, how many failed; and when one last did, which a good delivery after it doesn't clear.
ALTER TABLE webhooks ADD COLUMN logged_failed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE webhooks ADD COLUMN last_failed_at INTEGER;
UPDATE webhooks SET (logged_failed, last_failed_at) = (
  SELECT count(*), max(d.delivered_at) FROM webhook_deliveries d
  WHERE d.webhook_id = webhooks.webhook_id AND d.failed = 1
);

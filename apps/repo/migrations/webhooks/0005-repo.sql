-- The webhooks aspect, version 5: an organization's hooks hear every repository it owns (githost#604), so
-- each delivery in its log says which. Null in a repository's own log, where all of them are its own, and
-- for an organization's ping, which is about none.
ALTER TABLE webhook_deliveries ADD COLUMN repo_id INTEGER;

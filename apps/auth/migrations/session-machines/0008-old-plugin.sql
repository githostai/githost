-- 1 while the plugin on the session's computer is older than githost needs, so its text isn't taken
-- (githost/githost#752): the session's page says so, and how to update it. 0 again once it's new enough.
ALTER TABLE SessionMachine ADD COLUMN pluginOld INTEGER NOT NULL DEFAULT 0 CHECK (pluginOld IN (0, 1));

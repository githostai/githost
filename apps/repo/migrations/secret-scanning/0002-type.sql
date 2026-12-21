-- What kind of secret each placeholder stands for: githost's own token, as every one before this is, or another
-- service's key by its type (`npm_access_token`). Rows go within a day or their bypass's 3 hours.
ALTER TABLE push_bypasses ADD COLUMN type TEXT NOT NULL DEFAULT 'githost_token';

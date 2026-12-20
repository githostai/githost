-- A watcher who stopped keeps their row, with when they stopped: their notifications may still quote a
-- comment from while they watched, and its edit or delete has to reach them (notify/watcher-page).
-- Null while they watch. Who watches now is read through the index.
ALTER TABLE repo_subscriptions ADD COLUMN ended INTEGER;
CREATE INDEX repo_subscriptions_watching ON repo_subscriptions (account_id) WHERE ended IS NULL;

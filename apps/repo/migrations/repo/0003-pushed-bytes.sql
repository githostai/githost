-- Every byte git pushes have stored here and not settled one by one, counted from 0: sent with the
-- repository's facts, so its payer's Tenant adds what's new since the last count it heard.
ALTER TABLE repo ADD COLUMN pushed_bytes INTEGER NOT NULL DEFAULT 0;

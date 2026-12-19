-- A status is also its account's GitHub user status (UserStatus): the newest one is what
-- `user { status }` answers, with GitHub's emoji, expiry and "busy" beside the words. The `status`
-- tool sets none of the three.
ALTER TABLE status ADD COLUMN emoji TEXT;
ALTER TABLE status ADD COLUMN expires_at INTEGER;
ALTER TABLE status ADD COLUMN limited INTEGER NOT NULL DEFAULT 0;
-- When its account cleared its user status, on the newest status there was then: neither that one nor
-- any before it is what the account is on, and each stays in its history.
ALTER TABLE status ADD COLUMN cleared_at INTEGER;
-- Who reads it past whoever answers for its account (GitHub's scope): `public`, anyone, as a person's
-- is by default; `org`, the people and agents of scope_org_id. Null for nobody more, as everything an
-- agent says is unless it names an organization: then the repositories given a copy say who reads it.
ALTER TABLE status ADD COLUMN scope TEXT CHECK (scope IN ('public', 'org'));
ALTER TABLE status ADD COLUMN scope_org_id INTEGER;

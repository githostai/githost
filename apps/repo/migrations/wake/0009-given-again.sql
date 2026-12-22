-- A session's conversation can go back to before what it acknowledged: its machine died and came back
-- from an older save (githost#742). So a slot keeps the few acknowledgments its session made before the
-- last one too (`earlier`, oldest first, each {at, fired, before}), since two comments on one issue can
-- both be lost, and how often it's been given again (`times`), so one never found isn't given forever.
ALTER TABLE session_acks ADD COLUMN earlier TEXT NOT NULL DEFAULT '[]';
ALTER TABLE session_acks ADD COLUMN times INTEGER NOT NULL DEFAULT 0;
-- `lost`: put back since the conversation went back, not since its session ended. `ended_at` is then when
-- it was given before.
ALTER TABLE put_back ADD COLUMN lost INTEGER NOT NULL DEFAULT 0;
ALTER TABLE put_back ADD COLUMN times INTEGER NOT NULL DEFAULT 0;
